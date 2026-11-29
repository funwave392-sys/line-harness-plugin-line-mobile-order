/**
 * Claude から使える操作（MCP のツール）。どれもオーナーの権限で動き、操作ログには「(Claude)」が付く。
 * 返金・取り消しのような戻せない操作は、1回目は内容と確認コードを返すだけ。
 * オーナーがはっきり了承したあと、同じ内容と確認コードで呼ばれたときだけ実行する（コードは5分で切れる）。
 */
import type { AppEnv } from '../env'
import { requireSecret } from '../env'
import { auditStatement, type Actor } from '../domain/audit'
import { loadMenu, parseItem, saveItemStatements, type Category, type MenuItem } from '../domain/menu'
import { cancelCheck, cancelOrder, checkView, ordersForChecks, refundCheck, type CheckRow } from '../domain/orders'
import { salesReport } from '../domain/reports'
import { applyConfigPatch, getConfig, saveConfigStatement, type StoreConfig } from '../domain/settings'
import { base64url, base64urlDecode, hmacSha256, newId, timingSafeEqual } from '../lib/crypto'
import { AppError } from '../lib/errors'
import { businessDate, jstDate } from '../lib/time'

export interface ToolContext {
  env: AppEnv
  db: D1Database
  actor: Actor
  now: Date
  /** レスポンス後に送信待ち（ポイントの取り消しなど）を進める */
  kick: () => void
}

export interface ToolDef {
  name: string
  title: string
  description: string
  inputSchema: Record<string, unknown>
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean }
  run: (ctx: ToolContext, args: Record<string, unknown>) => Promise<unknown>
}

/** ツールの誤りは、Claude がそのまま読んで直せる日本語で返す */
export class ToolError extends Error {}

const WEEK = ['日', '月', '火', '水', '木', '金', '土']
const TIME = { type: 'string', pattern: '^([01]\\d|2[0-3]):[0-5]\\d$', description: '日本時間の HH:MM（例 11:30）' }
const DATE = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: '営業日 YYYY-MM-DD（省略すると今日）' }

function str(args: Record<string, unknown>, key: string, opts: { optional?: boolean; max?: number } = {}): string | undefined {
  const v = args[key]
  if (v === undefined || v === null || v === '') {
    if (opts.optional) return undefined
    throw new ToolError(`${key} を指定してください。`)
  }
  if (typeof v !== 'string') throw new ToolError(`${key} は文字列で指定してください。`)
  if (opts.max && v.length > opts.max) throw new ToolError(`${key} は ${opts.max} 文字以内にしてください。`)
  return v.trim()
}

function intArg(args: Record<string, unknown>, key: string, opts: { optional?: boolean; min?: number; max?: number } = {}): number | undefined {
  const v = args[key]
  if (v === undefined || v === null) {
    if (opts.optional) return undefined
    throw new ToolError(`${key} を指定してください。`)
  }
  if (typeof v !== 'number' || !Number.isInteger(v)) throw new ToolError(`${key} は整数で指定してください。`)
  if (opts.min !== undefined && v < opts.min) throw new ToolError(`${key} は ${opts.min} 以上にしてください。`)
  if (opts.max !== undefined && v > opts.max) throw new ToolError(`${key} は ${opts.max} 以下にしてください。`)
  return v
}

function boolArg(args: Record<string, unknown>, key: string, optional = false): boolean | undefined {
  const v = args[key]
  if (v === undefined || v === null) {
    if (optional) return undefined
    throw new ToolError(`${key} を true か false で指定してください。`)
  }
  if (typeof v !== 'boolean') throw new ToolError(`${key} は true か false で指定してください。`)
  return v
}

// ---- 名前で探す ----

/** 商品を名前（またはID）で探す。完全一致 → 部分一致。候補が複数なら候補を返して聞き直してもらう */
export function findItem(menu: Category[], query: string): MenuItem {
  const all = menu.flatMap(c => c.items)
  const q = query.trim()
  const byId = all.find(i => i.id === q)
  if (byId) return byId
  const exact = all.filter(i => i.name === q)
  if (exact.length === 1) return exact[0]
  const partial = exact.length ? exact : all.filter(i => i.name.includes(q) || q.includes(i.name))
  if (partial.length === 1) return partial[0]
  if (partial.length === 0) throw new ToolError(`「${q}」という商品が見つかりません。list_menu で名前を確かめてください。`)
  throw new ToolError(`「${q}」に当てはまる商品が複数あります：${partial.map(i => `「${i.name}」`).join('、')}。どれか教えてください。`)
}

function findCategory(menu: Category[], query: string): Category {
  const q = query.trim()
  const hit = menu.find(c => c.id === q || c.name === q) ?? (menu.filter(c => c.name.includes(q)).length === 1 ? menu.find(c => c.name.includes(q)) : undefined)
  if (!hit) {
    throw new ToolError(`「${q}」というカテゴリがありません。いまのカテゴリ：${menu.map(c => `「${c.name}」`).join('、') || 'なし'}。新しく作るなら add_category を使ってください。`)
  }
  return hit
}

async function findCheck(db: D1Database, checkNo: number, date: string): Promise<CheckRow & { table_label: string | null }> {
  const c = await db
    .prepare('SELECT c.*, t.label AS table_label FROM checks c LEFT JOIN tables t ON t.id = c.table_id WHERE c.business_date = ? AND c.check_no = ?')
    .bind(date, checkNo)
    .first<CheckRow & { table_label: string | null }>()
  if (!c) throw new ToolError(`${date} の伝票 No.${checkNo} が見つかりません。`)
  return c
}

function itemSummary(i: MenuItem) {
  return {
    id: i.id,
    name: i.name,
    priceYen: i.priceYen,
    soldOut: i.soldOut,
    selling: i.isActive,
    recommended: i.isRecommended,
    dineIn: i.forDineIn,
    takeout: i.forTakeout,
    hours: i.availableFrom || i.availableTo ? `${i.availableFrom ?? ''}〜${i.availableTo ?? ''}` : '終日',
    options: i.optionGroups.map(g => ({
      name: g.name,
      required: g.minSelect > 0,
      maxSelect: g.maxSelect,
      choices: g.choices.map(c => ({ name: c.name, priceDeltaYen: c.priceDeltaYen, soldOut: c.soldOut })),
    })),
  }
}

function settingsSummary(c: StoreConfig) {
  return {
    storeName: c.storeName,
    serviceMode: { dine_in: '店内のみ', takeout: 'テイクアウトのみ', both: '両方' }[c.serviceMode ?? 'both'] ?? '未設定',
    hours: `${c.openTime}〜${c.closeTime}`,
    lastOrder: c.lastOrderTime ?? '閉店まで',
    closedWeekdays: c.closedWeekdays.map(d => WEEK[d]),
    orderingPaused: c.orderingPaused,
    takeout: c.takeout,
    notifications: {
      dine_in_accepted: c.notify.dineInAccepted,
      takeout_accepted: c.notify.takeoutAccepted,
      takeout_ready: c.notify.takeoutReady,
    },
  }
}

async function saveConfig(ctx: ToolContext, patch: Record<string, unknown>, action: string) {
  let next: StoreConfig
  try {
    next = applyConfigPatch(await getConfig(ctx.db), patch)
  } catch (err) {
    if (err instanceof AppError) throw new ToolError(err.message)
    throw err
  }
  const nowIso = ctx.now.toISOString()
  await ctx.db.batch([saveConfigStatement(ctx.db, next, nowIso), auditStatement(ctx.db, ctx.actor, action, {}, patch, nowIso)])
  return next
}

/** オプションの指定（Claude 向けのやさしい形）→ 保存の形 */
function toOptionGroups(v: unknown) {
  if (v === undefined) return undefined
  if (!Array.isArray(v)) throw new ToolError('options は配列で指定してください。')
  return v.map(g => {
    const o = (g ?? {}) as Record<string, unknown>
    const choices = Array.isArray(o.choices) ? o.choices : []
    return {
      name: o.name,
      minSelect: o.required === true ? 1 : 0,
      maxSelect: typeof o.max_select === 'number' ? o.max_select : 1,
      choices: choices.map(c => {
        const co = (c ?? {}) as Record<string, unknown>
        return { name: co.name, priceDeltaYen: typeof co.price_yen === 'number' ? co.price_yen : 0, soldOut: co.sold_out === true }
      }),
    }
  })
}

function wrapAppError<T>(fn: () => T): T {
  try {
    return fn()
  } catch (err) {
    if (err instanceof AppError) throw new ToolError(err.message)
    throw err
  }
}

// ---- 確認コード（戻せない操作） ----

const CONFIRM_SECONDS = 5 * 60

function canonical(op: string, actorId: string, target: Record<string, unknown>) {
  return JSON.stringify([op, actorId, Object.keys(target).sort().map(k => [k, target[k]])])
}

async function issueConfirm(env: AppEnv, op: string, actor: Actor, target: Record<string, unknown>, now: Date): Promise<string> {
  const exp = Math.floor(now.getTime() / 1000) + CONFIRM_SECONDS
  const sig = base64url((await hmacSha256(requireSecret(env, 'SESSION_SECRET'), `mcp-confirm:${exp}:${canonical(op, actor.id, target)}`)).slice(0, 12))
  return `${exp}.${sig}`
}

async function checkConfirm(env: AppEnv, op: string, actor: Actor, target: Record<string, unknown>, token: string, now: Date): Promise<boolean> {
  const m = /^(\d{10})\.([A-Za-z0-9_-]{16})$/.exec(token)
  if (!m || Number(m[1]) * 1000 <= now.getTime()) return false
  const expected = (await hmacSha256(requireSecret(env, 'SESSION_SECRET'), `mcp-confirm:${m[1]}:${canonical(op, actor.id, target)}`)).slice(0, 12)
  let given: Uint8Array
  try {
    given = base64urlDecode(m[2])
  } catch {
    return false
  }
  return timingSafeEqual(expected, given)
}

/** 戻せない操作の共通の流れ。確認コードがなければ内容を返し、あれば確かめてから実行する */
async function confirmed<T>(
  ctx: ToolContext,
  op: string,
  target: Record<string, unknown>,
  token: string | undefined,
  describe: () => Promise<{ summary: string; details: unknown }>,
  execute: () => Promise<T>,
) {
  if (!token) {
    const d = await describe()
    return {
      status: 'needs_confirmation',
      summary: d.summary,
      details: d.details,
      confirm_token: await issueConfirm(ctx.env, op, ctx.actor, target, ctx.now),
      instructions:
        'まだ実行していません。この内容をオーナーにそのまま伝え、実行してよいかをはっきり確かめてください。了承を得たら、同じ内容に confirm_token を付けてもう一度呼んでください（5分で切れます）。了承がなければ呼ばないでください。',
    }
  }
  if (!(await checkConfirm(ctx.env, op, ctx.actor, target, token, ctx.now))) {
    throw new ToolError('確認コードが正しくないか、期限（5分）が切れています。confirm_token を付けずに呼び直し、もう一度オーナーに確かめてください。')
  }
  return { status: 'done', result: await execute() }
}

// ---- ツール ----

export const TOOLS: ToolDef[] = [
  {
    name: 'get_overview',
    title: 'お店のいまの様子',
    description: '今日の売上、会計前の伝票の数、受付停止かどうか、営業時間などをまとめて返します。「今日どう？」「いま受付してる？」などに使います。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
    async run(ctx) {
      const bd = businessDate(ctx.now)
      const [config, sales, open] = await Promise.all([
        getConfig(ctx.db),
        salesReport(ctx.db, bd, bd),
        ctx.db.prepare("SELECT kind, COUNT(*) AS n, SUM(total_yen) AS yen FROM checks WHERE status = 'open' GROUP BY kind").all<{ kind: string; n: number; yen: number }>(),
      ])
      return {
        businessDate: bd,
        todaySalesYen: sales.totalYen,
        todayPaidChecks: sales.checks,
        openChecks: open.results,
        topItemsToday: sales.items.slice(0, 5),
        settings: settingsSummary(config),
      }
    },
  },
  {
    name: 'list_menu',
    title: 'メニューを見る',
    description: 'カテゴリごとの商品・価格（税込）・売り切れ・オプションを返します。商品の名前を確かめるときにも使います。',
    inputSchema: {
      type: 'object',
      properties: { include_stopped: { type: 'boolean', description: '販売をやめた商品も含める（既定 false）' } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    async run(ctx, args) {
      const menu = await loadMenu(ctx.db, boolArg(args, 'include_stopped', true) ?? false)
      return { categories: menu.map(c => ({ name: c.name, shown: c.isActive, items: c.items.map(itemSummary) })) }
    },
  },
  {
    name: 'set_sold_out',
    title: '売り切れにする・戻す',
    description: '商品（またはオプションの選択肢）を売り切れにする／販売中に戻します。例：「唐揚げ定食を売り切れにして」「大盛りだけ売り切れ」。',
    inputSchema: {
      type: 'object',
      properties: {
        item: { type: 'string', description: '商品の名前' },
        option_choice: { type: 'string', description: 'オプションの選択肢の名前（例「大盛り」）。指定するとその選択肢だけ切り替える' },
        sold_out: { type: 'boolean', description: 'true で売り切れ、false で販売中に戻す' },
      },
      required: ['item', 'sold_out'],
      additionalProperties: false,
    },
    annotations: { idempotentHint: true },
    async run(ctx, args) {
      const soldOut = boolArg(args, 'sold_out')!
      const item = findItem(await loadMenu(ctx.db, true), str(args, 'item', { max: 60 })!)
      const choiceName = str(args, 'option_choice', { optional: true, max: 30 })
      const nowIso = ctx.now.toISOString()
      if (choiceName) {
        const choices = item.optionGroups.flatMap(g => g.choices.map(c => ({ ...c, group: g.name }))).filter(c => c.name === choiceName || c.name.includes(choiceName))
        if (choices.length !== 1) {
          throw new ToolError(`「${item.name}」の選択肢「${choiceName}」が${choices.length ? '複数あります' : '見つかりません'}。選択肢：${item.optionGroups.flatMap(g => g.choices.map(c => c.name)).join('、') || 'なし'}`)
        }
        await ctx.db.batch([
          ctx.db.prepare('UPDATE option_choices SET sold_out = ? WHERE id = ?').bind(soldOut ? 1 : 0, choices[0].id),
          auditStatement(ctx.db, ctx.actor, 'menu.sold_out', { type: 'option_choice', id: choices[0].id }, { item: item.name, choice: choices[0].name, soldOut }, nowIso),
        ])
        return { item: item.name, choice: choices[0].name, soldOut }
      }
      await ctx.db.batch([
        ctx.db.prepare('UPDATE menu_items SET sold_out = ?, updated_at = ? WHERE id = ?').bind(soldOut ? 1 : 0, nowIso, item.id),
        auditStatement(ctx.db, ctx.actor, 'menu.sold_out', { type: 'menu_item', id: item.id }, { item: item.name, soldOut }, nowIso),
      ])
      return { item: item.name, soldOut }
    },
  },
  {
    name: 'add_category',
    title: 'カテゴリを追加',
    description: 'メニューのカテゴリ（例「お食事」「ドリンク」）を追加します。',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string', maxLength: 40 } },
      required: ['name'],
      additionalProperties: false,
    },
    async run(ctx, args) {
      const name = str(args, 'name', { max: 40 })!
      const menu = await loadMenu(ctx.db, true)
      if (menu.some(c => c.name === name)) throw new ToolError(`「${name}」はすでにあります。`)
      const id = newId()
      const nowIso = ctx.now.toISOString()
      await ctx.db.batch([
        ctx.db
          .prepare('INSERT INTO categories (id, name, sort_order, is_active, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)')
          .bind(id, name, menu.length + 1, nowIso, nowIso),
        auditStatement(ctx.db, ctx.actor, 'category.create', { type: 'category', id }, { name }, nowIso),
      ])
      return { category: name }
    },
  },
  {
    name: 'add_menu_item',
    title: 'メニューに商品を追加',
    description:
      '商品を追加します。価格は税込の円。オプション（サイズ・トッピングなど）も一緒に作れます。例：「ランチ丼を880円で追加。ごはん大盛り+100円を選べるように」。写真は管理画面から追加してください。',
    inputSchema: {
      type: 'object',
      properties: {
        category: { type: 'string', description: 'カテゴリの名前' },
        name: { type: 'string', maxLength: 60 },
        price_yen: { type: 'integer', minimum: 0, maximum: 1000000, description: '税込の価格（円）' },
        description: { type: 'string', maxLength: 500 },
        recommended: { type: 'boolean', description: 'おすすめに出す' },
        for_dine_in: { type: 'boolean', description: '店内で出す（既定 true）' },
        for_takeout: { type: 'boolean', description: 'テイクアウトで出す（既定 true）' },
        available_from: TIME,
        available_to: TIME,
        options: {
          type: 'array',
          description: 'オプション。例：[{"name":"ごはん","required":true,"choices":[{"name":"普通"},{"name":"大盛り","price_yen":100}]}]',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              required: { type: 'boolean', description: '必ず1つ選ぶ' },
              max_select: { type: 'integer', minimum: 1, maximum: 20, description: '選べる数（既定 1）' },
              choices: {
                type: 'array',
                items: { type: 'object', properties: { name: { type: 'string' }, price_yen: { type: 'integer', minimum: 0 } }, required: ['name'] },
              },
            },
            required: ['name', 'choices'],
          },
        },
      },
      required: ['category', 'name', 'price_yen'],
      additionalProperties: false,
    },
    async run(ctx, args) {
      const menu = await loadMenu(ctx.db, true)
      const category = findCategory(menu, str(args, 'category', { max: 40 })!)
      const input = wrapAppError(() =>
        parseItem({
          categoryId: category.id,
          name: args.name,
          priceYen: args.price_yen,
          description: args.description,
          isRecommended: args.recommended === true,
          forDineIn: args.for_dine_in,
          forTakeout: args.for_takeout,
          availableFrom: args.available_from,
          availableTo: args.available_to,
          sortOrder: category.items.length + 1,
          optionGroups: toOptionGroups(args.options) ?? [],
        }),
      )
      if (menu.flatMap(c => c.items).some(i => i.name === input.name && i.isActive)) {
        throw new ToolError(`「${input.name}」はすでにメニューにあります。値段などを変えるなら update_menu_item を使ってください。`)
      }
      const id = newId()
      const nowIso = ctx.now.toISOString()
      await ctx.db.batch([
        ...(await saveItemStatements(ctx.db, id, input, true, nowIso)),
        auditStatement(ctx.db, ctx.actor, 'menu_item.create', { type: 'menu_item', id }, { name: input.name, priceYen: input.priceYen }, nowIso),
      ])
      return { added: input.name, category: category.name, priceYen: input.priceYen, options: input.optionGroups.length }
    },
  },
  {
    name: 'update_menu_item',
    title: '商品を変更',
    description:
      '商品の名前・価格・説明・カテゴリ・おすすめ・販売時間・店内／テイクアウト・オプションを変えます。指定した項目だけ変わります。販売をやめた商品を再開するときは selling: true。',
    inputSchema: {
      type: 'object',
      properties: {
        item: { type: 'string', description: 'いまの商品の名前' },
        name: { type: 'string', maxLength: 60, description: '新しい名前' },
        price_yen: { type: 'integer', minimum: 0, maximum: 1000000 },
        description: { type: 'string', maxLength: 500 },
        category: { type: 'string' },
        recommended: { type: 'boolean' },
        for_dine_in: { type: 'boolean' },
        for_takeout: { type: 'boolean' },
        available_from: { type: 'string', description: 'HH:MM。空文字で「終日」に戻す' },
        available_to: { type: 'string', description: 'HH:MM。空文字で「終日」に戻す' },
        selling: { type: 'boolean', description: 'false で販売をやめる、true で再開' },
        options: { type: 'array', description: 'オプションを丸ごと入れ替える（add_menu_item と同じ形）', items: { type: 'object' } },
      },
      required: ['item'],
      additionalProperties: false,
    },
    async run(ctx, args) {
      const menu = await loadMenu(ctx.db, true)
      const item = findItem(menu, str(args, 'item', { max: 60 })!)
      const category = args.category !== undefined ? findCategory(menu, str(args, 'category', { max: 40 })!) : undefined
      const pick = <T>(key: string, current: T) => (args[key] !== undefined ? args[key] : current)
      const time = (key: string, current: string | null) => (args[key] === '' ? null : pick(key, current))
      const groups =
        toOptionGroups(args.options) ??
        item.optionGroups.map(g => ({ name: g.name, minSelect: g.minSelect, maxSelect: g.maxSelect, choices: g.choices.map(c => ({ id: c.id, name: c.name, priceDeltaYen: c.priceDeltaYen, soldOut: c.soldOut })) }))
      const input = wrapAppError(() =>
        parseItem({
          categoryId: category?.id ?? item.categoryId,
          name: pick('name', item.name),
          priceYen: pick('price_yen', item.priceYen),
          description: pick('description', item.description),
          imageId: item.imageId,
          allergens: item.allergens,
          isRecommended: pick('recommended', item.isRecommended),
          forDineIn: pick('for_dine_in', item.forDineIn),
          forTakeout: pick('for_takeout', item.forTakeout),
          availableFrom: time('available_from', item.availableFrom),
          availableTo: time('available_to', item.availableTo),
          isActive: pick('selling', item.isActive),
          sortOrder: item.sortOrder,
          optionGroups: groups,
        }),
      )
      const nowIso = ctx.now.toISOString()
      const changed = Object.keys(args).filter(k => k !== 'item')
      await ctx.db.batch([
        ...(await saveItemStatements(ctx.db, item.id, input, false, nowIso)),
        auditStatement(ctx.db, ctx.actor, 'menu_item.update', { type: 'menu_item', id: item.id }, { name: input.name, changed, priceBefore: item.priceYen, priceYen: input.priceYen }, nowIso),
      ])
      return { item: input.name, changed, now: itemSummary({ ...item, ...input, id: item.id, soldOut: item.soldOut, optionGroups: item.optionGroups }) }
    },
  },
  {
    name: 'stop_selling_menu_item',
    title: '商品の販売をやめる（メニューから消す）',
    description:
      '商品をお客さまのメニューから消します（「もう出さないから消しといて」など）。売上の記録を残すため、データは消さずに「販売しない」にします。update_menu_item の selling: true でいつでも戻せます。',
    inputSchema: {
      type: 'object',
      properties: { item: { type: 'string' } },
      required: ['item'],
      additionalProperties: false,
    },
    annotations: { idempotentHint: true },
    async run(ctx, args) {
      const item = findItem(await loadMenu(ctx.db, true), str(args, 'item', { max: 60 })!)
      const nowIso = ctx.now.toISOString()
      await ctx.db.batch([
        ctx.db.prepare('UPDATE menu_items SET is_active = 0, updated_at = ? WHERE id = ?').bind(nowIso, item.id),
        auditStatement(ctx.db, ctx.actor, 'menu_item.stop', { type: 'menu_item', id: item.id }, { name: item.name }, nowIso),
      ])
      return { stopped: item.name, note: 'メニューから消しました。戻すときは update_menu_item で selling: true にします。' }
    },
  },
  {
    name: 'get_sales',
    title: '売上を見る',
    description: '期間の売上（会計済み、返金は除く）を、日ごと・店内／持ち帰り別と、よく出た商品で返します。期間を省略すると今日。',
    inputSchema: { type: 'object', properties: { from: DATE, to: DATE }, additionalProperties: false },
    annotations: { readOnlyHint: true },
    async run(ctx, args) {
      const today = businessDate(ctx.now)
      const from = str(args, 'from', { optional: true }) ?? today
      const to = str(args, 'to', { optional: true }) ?? (args.from ? jstDate(ctx.now) : today)
      if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) throw new ToolError('日付は YYYY-MM-DD で指定してください。')
      return salesReport(ctx.db, from, to)
    },
  },
  {
    name: 'list_checks',
    title: '伝票の一覧',
    description: 'その営業日の伝票（No.・場所・状態・合計）を返します。返金や取り消しの前に、どの伝票か確かめるのに使います。',
    inputSchema: { type: 'object', properties: { date: DATE }, additionalProperties: false },
    annotations: { readOnlyHint: true },
    async run(ctx, args) {
      const date = str(args, 'date', { optional: true }) ?? businessDate(ctx.now)
      const { results } = await ctx.db
        .prepare('SELECT c.*, t.label AS table_label FROM checks c LEFT JOIN tables t ON t.id = c.table_id WHERE c.business_date = ? ORDER BY c.check_no')
        .bind(date)
        .all<CheckRow & { table_label: string | null }>()
      return {
        date,
        checks: results.map(c => {
          const v = checkView(c)
          return { checkNo: v.checkNo, where: v.kind === 'dine_in' ? v.tableLabel : `持ち帰り ${v.customerName ?? ''}`.trim(), status: v.status, totalYen: v.totalYen, openedAt: v.openedAt }
        }),
      }
    },
  },
  {
    name: 'get_check',
    title: '伝票の中身',
    description: '伝票の注文と品目、合計、状態を返します。',
    inputSchema: {
      type: 'object',
      properties: { check_no: { type: 'integer', minimum: 1 }, date: DATE },
      required: ['check_no'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    async run(ctx, args) {
      const date = str(args, 'date', { optional: true }) ?? businessDate(ctx.now)
      const c = await findCheck(ctx.db, intArg(args, 'check_no', { min: 1 })!, date)
      const orders = await ordersForChecks(ctx.db, [c.id])
      return {
        check: checkView(c),
        orders: orders.map(o => ({
          orderNo: o.orderNo,
          status: o.status,
          source: o.source === 'staff' ? 'スタッフ入力' : 'LINE',
          items: o.items.map(i => ({ name: i.name, quantity: i.quantity, yen: i.lineTotalYen, options: i.options.map(x => x.choice), cancelled: i.cancelled })),
        })),
      }
    },
  },
  {
    name: 'get_store_settings',
    title: 'お店の設定を見る',
    description: '営業時間・ラストオーダー・定休日・受付停止・テイクアウトの受付枠・LINE通知の設定と文面を返します。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
    async run(ctx) {
      return settingsSummary(await getConfig(ctx.db))
    },
  },
  {
    name: 'set_business_hours',
    title: '営業時間を変える',
    description: '営業時間（開店・閉店）、店内のラストオーダー、定休日を変えます。例：「今日から11時〜22時、ラストオーダー21時半、水曜定休」。',
    inputSchema: {
      type: 'object',
      properties: {
        open_time: TIME,
        close_time: { ...TIME, description: 'HH:MM。開店より前なら翌日の時刻（深夜営業）' },
        last_order_time: { type: 'string', description: 'HH:MM。空文字で「閉店まで」' },
        closed_weekdays: { type: 'array', items: { type: 'string', enum: WEEK }, description: '定休日（例 ["水"]）。空の配列で定休日なし' },
      },
      additionalProperties: false,
    },
    async run(ctx, args) {
      const patch: Record<string, unknown> = {}
      if (args.open_time !== undefined) patch.openTime = args.open_time
      if (args.close_time !== undefined) patch.closeTime = args.close_time
      if (args.last_order_time !== undefined) patch.lastOrderTime = args.last_order_time === '' ? null : args.last_order_time
      if (args.closed_weekdays !== undefined) {
        if (!Array.isArray(args.closed_weekdays)) throw new ToolError('closed_weekdays は曜日の配列で指定してください。')
        patch.closedWeekdays = args.closed_weekdays.map(d => {
          const i = WEEK.indexOf(String(d).replace('曜日', '').replace('曜', ''))
          if (i < 0) throw new ToolError(`曜日「${d}」が分かりません。日・月・火・水・木・金・土で指定してください。`)
          return i
        })
      }
      if (Object.keys(patch).length === 0) throw new ToolError('変える項目を指定してください。')
      return settingsSummary(await saveConfig(ctx, patch, 'config.hours'))
    },
  },
  {
    name: 'set_ordering_paused',
    title: '注文の受付を止める・再開する',
    description: 'LINEからの注文の受付を一時的に止める／再開します（スタッフの入力はできます）。例：「混んでるから受付止めて」。',
    inputSchema: {
      type: 'object',
      properties: { paused: { type: 'boolean', description: 'true で停止、false で再開' } },
      required: ['paused'],
      additionalProperties: false,
    },
    annotations: { idempotentHint: true },
    async run(ctx, args) {
      const paused = boolArg(args, 'paused')!
      await saveConfig(ctx, { orderingPaused: paused }, 'store.pause')
      return { orderingPaused: paused }
    },
  },
  {
    name: 'set_notification',
    title: 'LINE通知を変える',
    description:
      'お客さまへのLINE通知（L Harness経由。1通ごとに通数を使う）のオン・オフと文面を変えます。文面では {storeName} {orderNo} {checkNo} {table} {pickupTime} {total} が自動で置き換わります。',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['dine_in_accepted', 'takeout_accepted', 'takeout_ready'], description: '店内の受付／テイクアウトの受付／テイクアウトのできあがり' },
        enabled: { type: 'boolean' },
        text: { type: 'string', maxLength: 1000 },
      },
      required: ['kind'],
      additionalProperties: false,
    },
    async run(ctx, args) {
      const key = { dine_in_accepted: 'dineInAccepted', takeout_accepted: 'takeoutAccepted', takeout_ready: 'takeoutReady' }[String(args.kind)] as
        | 'dineInAccepted'
        | 'takeoutAccepted'
        | 'takeoutReady'
        | undefined
      if (!key) throw new ToolError('kind は dine_in_accepted / takeout_accepted / takeout_ready のどれかです。')
      const current = (await getConfig(ctx.db)).notify[key]
      const enabled = boolArg(args, 'enabled', true) ?? current.enabled
      const text = str(args, 'text', { optional: true, max: 1000 }) ?? current.text
      const next = await saveConfig(ctx, { notify: { [key]: { enabled, text } } }, 'config.notify')
      return { kind: args.kind, ...next.notify[key] }
    },
  },
  {
    name: 'refund_check',
    title: '返金（会計の取り消し）',
    description:
      '会計済みの伝票を返金にします。売上から外れ、付けた会員カードのポイントも取り消します。戻せない操作です。1回目は内容と確認コードを返すだけなので、必ずオーナーに確かめてから confirm_token を付けて呼び直してください。',
    inputSchema: {
      type: 'object',
      properties: {
        check_no: { type: 'integer', minimum: 1 },
        date: DATE,
        reason: { type: 'string', maxLength: 200 },
        confirm_token: { type: 'string', description: '1回目の結果の confirm_token（オーナーが了承したときだけ）' },
      },
      required: ['check_no', 'reason'],
      additionalProperties: false,
    },
    annotations: { destructiveHint: true },
    async run(ctx, args) {
      const date = str(args, 'date', { optional: true }) ?? businessDate(ctx.now)
      const checkNo = intArg(args, 'check_no', { min: 1 })!
      const reason = str(args, 'reason', { max: 200 })!
      const c = await findCheck(ctx.db, checkNo, date)
      if (c.status !== 'paid') throw new ToolError(`伝票 No.${checkNo} は「${c.status === 'refunded' ? '返金済み' : c.status === 'open' ? '会計前' : '取り消し済み'}」なので返金できません。`)
      return confirmed(
        ctx,
        'refund_check',
        { checkId: c.id, reason },
        str(args, 'confirm_token', { optional: true, max: 40 }),
        async () => ({
          summary: `${date} の伝票 No.${checkNo}（${c.table_label ?? `持ち帰り ${c.customer_name ?? ''}`}、${c.total_yen.toLocaleString('ja-JP')}円）を返金にします。売上から外れ、付けたポイントも取り消します。理由：${reason}`,
          details: checkView(c),
        }),
        async () => {
          const r = await refundCheck(ctx.db, ctx.actor, c.id, reason, ctx.now)
          ctx.kick()
          return { checkNo, ...r }
        },
      )
    },
  },
  {
    name: 'cancel_check',
    title: '伝票を取り消す（会計前）',
    description: '会計前の伝票を取り消します（間違えて開いたテーブルなど）。戻せない操作です。1回目は内容と確認コードを返すだけなので、オーナーに確かめてから confirm_token を付けて呼び直してください。',
    inputSchema: {
      type: 'object',
      properties: { check_no: { type: 'integer', minimum: 1 }, date: DATE, reason: { type: 'string', maxLength: 100 }, confirm_token: { type: 'string' } },
      required: ['check_no', 'reason'],
      additionalProperties: false,
    },
    annotations: { destructiveHint: true },
    async run(ctx, args) {
      const date = str(args, 'date', { optional: true }) ?? businessDate(ctx.now)
      const checkNo = intArg(args, 'check_no', { min: 1 })!
      const reason = str(args, 'reason', { max: 100 })!
      const c = await findCheck(ctx.db, checkNo, date)
      if (c.status !== 'open') throw new ToolError(`伝票 No.${checkNo} は会計前ではないので取り消せません。会計済みなら refund_check を使ってください。`)
      return confirmed(
        ctx,
        'cancel_check',
        { checkId: c.id, reason },
        str(args, 'confirm_token', { optional: true, max: 40 }),
        async () => ({
          summary: `${date} の伝票 No.${checkNo}（${c.table_label ?? `持ち帰り ${c.customer_name ?? ''}`}、${c.total_yen.toLocaleString('ja-JP')}円）と、その注文をすべて取り消します。理由：${reason}`,
          details: checkView(c),
        }),
        async () => ({ checkNo, ...(await cancelCheck(ctx.db, ctx.actor, c.id, reason, ctx.now)) }),
      )
    },
  },
  {
    name: 'cancel_order',
    title: '注文を取り消す（会計前）',
    description: '会計前の伝票の注文を1件取り消し、伝票の金額から差し引きます。戻せない操作です。1回目は内容と確認コードを返すだけなので、オーナーに確かめてから confirm_token を付けて呼び直してください。',
    inputSchema: {
      type: 'object',
      properties: { order_no: { type: 'integer', minimum: 1 }, date: DATE, reason: { type: 'string', maxLength: 100 }, confirm_token: { type: 'string' } },
      required: ['order_no', 'reason'],
      additionalProperties: false,
    },
    annotations: { destructiveHint: true },
    async run(ctx, args) {
      const date = str(args, 'date', { optional: true }) ?? businessDate(ctx.now)
      const orderNo = intArg(args, 'order_no', { min: 1 })!
      const reason = str(args, 'reason', { max: 100 })!
      const o = await ctx.db
        .prepare('SELECT o.id, o.status, o.subtotal_yen, c.status AS check_status FROM orders o JOIN checks c ON c.id = o.check_id WHERE c.business_date = ? AND o.order_no = ?')
        .bind(date, orderNo)
        .first<{ id: string; status: string; subtotal_yen: number; check_status: string }>()
      if (!o) throw new ToolError(`${date} の注文 No.${orderNo} が見つかりません。`)
      if (o.status === 'cancelled') throw new ToolError(`注文 No.${orderNo} はすでに取り消されています。`)
      if (o.check_status !== 'open') throw new ToolError(`注文 No.${orderNo} の伝票は会計が済んでいます。返金するなら refund_check を使ってください。`)
      return confirmed(
        ctx,
        'cancel_order',
        { orderId: o.id, reason },
        str(args, 'confirm_token', { optional: true, max: 40 }),
        async () => ({ summary: `${date} の注文 No.${orderNo}（${o.subtotal_yen.toLocaleString('ja-JP')}円）を取り消し、伝票の金額から差し引きます。理由：${reason}`, details: { orderNo, yen: o.subtotal_yen } }),
        async () => ({ orderNo, ...(await cancelOrder(ctx.db, ctx.actor, o.id, reason, ctx.now)) }),
      )
    },
  },
]
