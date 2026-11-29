import { newId } from '../lib/crypto'
import { AppError, badRequest, notFound } from '../lib/errors'
import { asObject, int, reqInt, reqStr, str } from '../lib/validate'
import { withinItemHours } from './hours'

export type OrderKind = 'dine_in' | 'takeout'

export interface OptionChoice {
  id: string
  name: string
  priceDeltaYen: number
  soldOut: boolean
}

export interface OptionGroup {
  id: string
  name: string
  minSelect: number
  maxSelect: number
  choices: OptionChoice[]
}

export interface MenuItem {
  id: string
  categoryId: string
  name: string
  description: string
  priceYen: number
  imageId: string | null
  allergens: string[]
  isRecommended: boolean
  forDineIn: boolean
  forTakeout: boolean
  /** 飲食料品（テイクアウトは軽減税率 8%）。お酒・グッズなどは false で、いつも 10% */
  reducedTax: boolean
  availableFrom: string | null
  availableTo: string | null
  soldOut: boolean
  isActive: boolean
  sortOrder: number
  optionGroups: OptionGroup[]
}

export interface Category {
  id: string
  name: string
  sortOrder: number
  isActive: boolean
  items: MenuItem[]
}

/** 特定原材料など（表示用。お店が自由に選ぶ） */
export const ALLERGENS = ['えび', 'かに', 'くるみ', '小麦', 'そば', '卵', '乳', '落花生', 'アーモンド', '大豆', 'ごま', 'いか', 'さば', '牛肉', '豚肉', '鶏肉'] as const

interface ItemRow {
  id: string
  category_id: string
  name: string
  description: string
  price_yen: number
  image_id: string | null
  allergens: string
  is_recommended: number
  for_dine_in: number
  for_takeout: number
  reduced_tax: number
  available_from: string | null
  available_to: string | null
  sold_out: number
  is_active: number
  sort_order: number
}

/** メニュー全体を読み込む。includeInactive=false なら販売をやめた商品・カテゴリを除く。 */
export async function loadMenu(db: D1Database, includeInactive = false): Promise<Category[]> {
  const [cats, items, groups, choices] = await db.batch([
    db.prepare('SELECT id, name, sort_order, is_active FROM categories ORDER BY sort_order, created_at'),
    db.prepare('SELECT * FROM menu_items ORDER BY sort_order, created_at'),
    db.prepare('SELECT * FROM option_groups ORDER BY sort_order, rowid'),
    db.prepare('SELECT * FROM option_choices ORDER BY sort_order, rowid'),
  ])
  const choicesByGroup = new Map<string, OptionChoice[]>()
  for (const c of choices.results as { id: string; group_id: string; name: string; price_delta_yen: number; sold_out: number }[]) {
    const list = choicesByGroup.get(c.group_id) ?? []
    list.push({ id: c.id, name: c.name, priceDeltaYen: c.price_delta_yen, soldOut: c.sold_out === 1 })
    choicesByGroup.set(c.group_id, list)
  }
  const groupsByItem = new Map<string, OptionGroup[]>()
  for (const g of groups.results as { id: string; menu_item_id: string; name: string; min_select: number; max_select: number }[]) {
    const list = groupsByItem.get(g.menu_item_id) ?? []
    list.push({ id: g.id, name: g.name, minSelect: g.min_select, maxSelect: g.max_select, choices: choicesByGroup.get(g.id) ?? [] })
    groupsByItem.set(g.menu_item_id, list)
  }
  const itemsByCat = new Map<string, MenuItem[]>()
  for (const r of items.results as unknown as ItemRow[]) {
    if (!includeInactive && r.is_active !== 1) continue
    const list = itemsByCat.get(r.category_id) ?? []
    list.push(rowToItem(r, groupsByItem.get(r.id) ?? []))
    itemsByCat.set(r.category_id, list)
  }
  return (cats.results as { id: string; name: string; sort_order: number; is_active: number }[])
    .filter(c => includeInactive || c.is_active === 1)
    .map(c => ({ id: c.id, name: c.name, sortOrder: c.sort_order, isActive: c.is_active === 1, items: itemsByCat.get(c.id) ?? [] }))
}

function rowToItem(r: ItemRow, optionGroups: OptionGroup[]): MenuItem {
  let allergens: string[] = []
  try {
    allergens = JSON.parse(r.allergens)
  } catch {
    // 壊れた値は空として扱う
  }
  return {
    id: r.id,
    categoryId: r.category_id,
    name: r.name,
    description: r.description,
    priceYen: r.price_yen,
    imageId: r.image_id,
    allergens,
    isRecommended: r.is_recommended === 1,
    forDineIn: r.for_dine_in === 1,
    forTakeout: r.for_takeout === 1,
    reducedTax: r.reduced_tax !== 0,
    availableFrom: r.available_from,
    availableTo: r.available_to,
    soldOut: r.sold_out === 1,
    isActive: r.is_active === 1,
    sortOrder: r.sort_order,
    optionGroups,
  }
}

/** お客さま・スタッフの注文画面用。その注文の形で出す商品だけ。売り切れは表示したまま印を付ける。 */
export function menuForKind(menu: Category[], kind: OrderKind, at: Date) {
  return menu
    .map(c => ({
      id: c.id,
      name: c.name,
      items: c.items
        .filter(i => (kind === 'dine_in' ? i.forDineIn : i.forTakeout))
        .map(i => ({
          id: i.id,
          name: i.name,
          description: i.description,
          priceYen: i.priceYen,
          imageId: i.imageId,
          allergens: i.allergens,
          isRecommended: i.isRecommended,
          soldOut: i.soldOut,
          availableNow: withinItemHours(i.availableFrom, i.availableTo, at),
          availableFrom: i.availableFrom,
          availableTo: i.availableTo,
          optionGroups: i.optionGroups,
        })),
    }))
    .filter(c => c.items.length > 0)
}

// ---- 注文の金額計算（画面から来た金額は使わず、必ずここで計算する） ----

export interface CartLineInput {
  menuItemId: string
  quantity: number
  choiceIds: string[]
}

export interface PricedLine {
  menuItemId: string
  name: string
  unitPriceYen: number
  options: { group: string; choice: string; priceDeltaYen: number }[]
  quantity: number
  lineTotalYen: number
  /** 消費税率（税込の金額に含まれる率）。店内は 10%、テイクアウトの飲食料品は 8% */
  taxRate: 8 | 10
}

/** その注文の形での税率 */
export function taxRateFor(item: Pick<MenuItem, 'reducedTax'>, kind: OrderKind): 8 | 10 {
  return kind === 'takeout' && item.reducedTax ? 8 : 10
}

export function parseCart(body: unknown, maxItems: number): CartLineInput[] {
  if (!Array.isArray(body) || body.length === 0) throw badRequest('empty_cart', '商品を選んでください。')
  if (body.length > 50) throw badRequest('cart_too_large', '一度に注文できる品目が多すぎます。')
  const lines = body.map(raw => {
    const o = asObject(raw)
    const choiceIds = o.choiceIds === undefined ? [] : o.choiceIds
    if (!Array.isArray(choiceIds) || choiceIds.length > 40 || choiceIds.some(c => typeof c !== 'string' || c.length > 64)) {
      throw badRequest('invalid_options', 'オプションの選び方が正しくありません。')
    }
    return {
      menuItemId: reqStr(o.menuItemId, '商品', { max: 64 }),
      quantity: reqInt(o.quantity, '数量', { min: 1, max: 99 }),
      choiceIds: choiceIds as string[],
    }
  })
  const total = lines.reduce((s, l) => s + l.quantity, 0)
  if (total > maxItems) throw badRequest('too_many_items', `1回に注文できるのは合計 ${maxItems} 個までです。`)
  return lines
}

/**
 * カートに値段を付ける。売り切れ・販売時間外・この注文の形で出さない商品・オプションの選び方の誤りはエラー。
 * at は「提供する時刻」（店内は今、テイクアウトは受け取り時刻）。
 */
export function priceCart(menu: Category[], lines: CartLineInput[], kind: OrderKind, at: Date): PricedLine[] {
  const items = new Map<string, MenuItem>()
  for (const c of menu) for (const i of c.items) if (i.isActive) items.set(i.id, i)
  return lines.map(line => {
    const item = items.get(line.menuItemId)
    if (!item) throw new AppError(409, 'item_unavailable', 'メニューが変わりました。画面を読み込み直してください。')
    if (kind === 'dine_in' ? !item.forDineIn : !item.forTakeout) {
      throw new AppError(409, 'item_unavailable', `「${item.name}」は${kind === 'dine_in' ? '店内' : 'テイクアウト'}では注文できません。`)
    }
    if (item.soldOut) throw new AppError(409, 'sold_out', `「${item.name}」は売り切れました。`, { menuItemId: item.id })
    if (!withinItemHours(item.availableFrom, item.availableTo, at)) {
      throw new AppError(409, 'outside_item_hours', `「${item.name}」は ${item.availableFrom ?? ''}〜${item.availableTo ?? ''} の販売です。`)
    }
    const chosen = new Set(line.choiceIds)
    if (chosen.size !== line.choiceIds.length) throw badRequest('invalid_options', '同じオプションが重なっています。')
    // 知らない選択肢があれば、先に「メニューが変わった」と伝える（必須の未選択より先）
    const allChoices = new Set(item.optionGroups.flatMap(g => g.choices.map(c => c.id)))
    if (line.choiceIds.some(id => !allChoices.has(id))) {
      throw new AppError(409, 'item_unavailable', `「${item.name}」のオプションが変わりました。選び直してください。`)
    }
    const options: PricedLine['options'] = []
    for (const g of item.optionGroups) {
      const picked = g.choices.filter(c => chosen.has(c.id))
      if (picked.length < g.minSelect) throw badRequest('option_required', `「${item.name}」の「${g.name}」を選んでください。`)
      if (picked.length > g.maxSelect) throw badRequest('option_too_many', `「${item.name}」の「${g.name}」は ${g.maxSelect} つまで選べます。`)
      for (const c of picked) {
        if (c.soldOut) throw new AppError(409, 'sold_out', `「${item.name}」の「${c.name}」は売り切れました。`)
        options.push({ group: g.name, choice: c.name, priceDeltaYen: c.priceDeltaYen })
      }
    }
    const unit = item.priceYen + options.reduce((s, o) => s + o.priceDeltaYen, 0)
    return { menuItemId: item.id, name: item.name, unitPriceYen: unit, options, quantity: line.quantity, lineTotalYen: unit * line.quantity, taxRate: taxRateFor(item, kind) }
  })
}

// ---- 管理画面 ----

export function parseCategory(body: Record<string, unknown>) {
  return {
    name: reqStr(body.name, 'カテゴリ名', { max: 40 }),
    sortOrder: int(body.sortOrder, '並び順', { min: 0, max: 9999, optional: true }) ?? 0,
    isActive: body.isActive === undefined ? true : body.isActive === true,
  }
}

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/

export interface ItemInput {
  categoryId: string
  name: string
  description: string
  priceYen: number
  imageId: string | null
  allergens: string[]
  isRecommended: boolean
  forDineIn: boolean
  forTakeout: boolean
  reducedTax: boolean
  availableFrom: string | null
  availableTo: string | null
  isActive: boolean
  sortOrder: number
  optionGroups: { name: string; minSelect: number; maxSelect: number; choices: { id?: string; name: string; priceDeltaYen: number; soldOut: boolean }[] }[]
}

export function parseItem(body: Record<string, unknown>): ItemInput {
  const allergens = body.allergens ?? []
  if (!Array.isArray(allergens) || allergens.some(a => typeof a !== 'string' || a.length > 20) || allergens.length > 30) {
    throw badRequest('invalid_allergens', 'アレルギー表示が正しくありません。')
  }
  const from = str(body.availableFrom, '販売開始時刻', { optional: true, pattern: TIME_RE }) ?? null
  const to = str(body.availableTo, '販売終了時刻', { optional: true, pattern: TIME_RE }) ?? null
  const groupsRaw = body.optionGroups ?? []
  if (!Array.isArray(groupsRaw) || groupsRaw.length > 10) throw badRequest('invalid_option_groups', 'オプションは10種類までです。')
  const optionGroups = groupsRaw.map(g => {
    const o = asObject(g)
    const choicesRaw = o.choices
    if (!Array.isArray(choicesRaw) || choicesRaw.length === 0 || choicesRaw.length > 20) {
      throw badRequest('invalid_option_choices', 'オプションの選択肢は1〜20個にしてください。')
    }
    const choices = choicesRaw.map(c => {
      const co = asObject(c)
      return {
        id: str(co.id, '選択肢ID', { optional: true, max: 64 }),
        name: reqStr(co.name, '選択肢の名前', { max: 30 }),
        priceDeltaYen: int(co.priceDeltaYen, '追加料金', { min: 0, max: 100_000, optional: true }) ?? 0,
        soldOut: co.soldOut === true,
      }
    })
    const minSelect = int(o.minSelect, '最低選択数', { min: 0, max: 20, optional: true }) ?? 0
    const maxSelect = int(o.maxSelect, '最大選択数', { min: 1, max: 20, optional: true }) ?? 1
    if (minSelect > maxSelect) throw badRequest('invalid_option_select', '最低選択数は最大選択数以下にしてください。')
    if (minSelect > choices.length) throw badRequest('invalid_option_select', '最低選択数が選択肢の数より多くなっています。')
    return { name: reqStr(o.name, 'オプション名', { max: 30 }), minSelect, maxSelect, choices }
  })
  const forDineIn = body.forDineIn === undefined ? true : body.forDineIn === true
  const forTakeout = body.forTakeout === undefined ? true : body.forTakeout === true
  if (!forDineIn && !forTakeout) throw badRequest('invalid_kind', '店内かテイクアウトのどちらかで出すようにしてください。')
  return {
    categoryId: reqStr(body.categoryId, 'カテゴリ', { max: 64 }),
    name: reqStr(body.name, '商品名', { max: 60 }),
    description: str(body.description, '説明', { optional: true, max: 500 }) ?? '',
    priceYen: reqInt(body.priceYen, '価格', { min: 0, max: 1_000_000 }),
    imageId: str(body.imageId, '写真', { optional: true, max: 64 }) ?? null,
    allergens: allergens as string[],
    isRecommended: body.isRecommended === true,
    forDineIn,
    forTakeout,
    reducedTax: body.reducedTax === undefined ? true : body.reducedTax === true,
    availableFrom: from,
    availableTo: to,
    isActive: body.isActive === undefined ? true : body.isActive === true,
    sortOrder: int(body.sortOrder, '並び順', { min: 0, max: 9999, optional: true }) ?? 0,
    optionGroups,
  }
}

/**
 * 商品の保存（オプションは丸ごと入れ替える）。
 * 選択肢のIDは、その商品にもともとあったものなら引き継ぐ（お客さまのカートに入っている選択肢が、保存しただけで使えなくならないように）。
 */
export async function saveItemStatements(db: D1Database, id: string, input: ItemInput, isNew: boolean, nowIso: string) {
  const cat = await db.prepare('SELECT 1 AS ok FROM categories WHERE id = ?').bind(input.categoryId).first()
  if (!cat) throw notFound('カテゴリが見つかりません。')
  if (input.imageId) {
    const img = await db.prepare('SELECT 1 AS ok FROM images WHERE id = ?').bind(input.imageId).first()
    if (!img) throw badRequest('invalid_image', '写真が見つかりません。もう一度アップロードしてください。')
  }
  const owned = new Set<string>()
  if (!isNew) {
    const { results } = await db
      .prepare('SELECT c.id FROM option_choices c JOIN option_groups g ON g.id = c.group_id WHERE g.menu_item_id = ?')
      .bind(id)
      .all<{ id: string }>()
    for (const r of results) owned.add(r.id)
  }
  const s: D1PreparedStatement[] = []
  if (isNew) {
    s.push(
      db
        .prepare(
          `INSERT INTO menu_items (id, category_id, name, description, price_yen, image_id, allergens, is_recommended, for_dine_in, for_takeout, reduced_tax,
             available_from, available_to, sold_out, is_active, sort_order, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
        )
        .bind(
          id,
          input.categoryId,
          input.name,
          input.description,
          input.priceYen,
          input.imageId,
          JSON.stringify(input.allergens),
          input.isRecommended ? 1 : 0,
          input.forDineIn ? 1 : 0,
          input.forTakeout ? 1 : 0,
          input.reducedTax ? 1 : 0,
          input.availableFrom,
          input.availableTo,
          input.isActive ? 1 : 0,
          input.sortOrder,
          nowIso,
          nowIso,
        ),
    )
  } else {
    s.push(
      db
        .prepare(
          `UPDATE menu_items SET category_id = ?, name = ?, description = ?, price_yen = ?, image_id = ?, allergens = ?, is_recommended = ?,
             for_dine_in = ?, for_takeout = ?, reduced_tax = ?, available_from = ?, available_to = ?, is_active = ?, sort_order = ?, updated_at = ? WHERE id = ?`,
        )
        .bind(
          input.categoryId,
          input.name,
          input.description,
          input.priceYen,
          input.imageId,
          JSON.stringify(input.allergens),
          input.isRecommended ? 1 : 0,
          input.forDineIn ? 1 : 0,
          input.forTakeout ? 1 : 0,
          input.reducedTax ? 1 : 0,
          input.availableFrom,
          input.availableTo,
          input.isActive ? 1 : 0,
          input.sortOrder,
          nowIso,
          id,
        ),
      db.prepare('DELETE FROM option_choices WHERE group_id IN (SELECT id FROM option_groups WHERE menu_item_id = ?)').bind(id),
      db.prepare('DELETE FROM option_groups WHERE menu_item_id = ?').bind(id),
    )
  }
  input.optionGroups.forEach((g, gi) => {
    const gid = newId()
    s.push(
      db
        .prepare('INSERT INTO option_groups (id, menu_item_id, name, min_select, max_select, sort_order) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(gid, id, g.name, g.minSelect, g.maxSelect, gi),
    )
    g.choices.forEach((c, ci) => {
      s.push(
        db
          .prepare('INSERT INTO option_choices (id, group_id, name, price_delta_yen, sold_out, sort_order) VALUES (?, ?, ?, ?, ?, ?)')
          .bind(c.id && owned.has(c.id) ? c.id : newId(), gid, c.name, c.priceDeltaYen, c.soldOut ? 1 : 0, ci),
      )
    })
  })
  return s
}
