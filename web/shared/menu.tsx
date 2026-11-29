/** メニューの表示・オプション選択・カート（お客さま用LIFFとスタッフのハンディ注文で共通） */
import { useMemo, useState } from 'preact/hooks'
import { yen } from './api'

export interface Choice {
  id: string
  name: string
  priceDeltaYen: number
  soldOut: boolean
}

export interface Group {
  id: string
  name: string
  minSelect: number
  maxSelect: number
  choices: Choice[]
}

export interface Item {
  id: string
  name: string
  description: string
  priceYen: number
  imageId: string | null
  allergens: string[]
  isRecommended: boolean
  soldOut: boolean
  availableNow: boolean
  availableFrom: string | null
  availableTo: string | null
  optionGroups: Group[]
}

export interface Category {
  id: string
  name: string
  items: Item[]
}

export interface CartLine {
  key: string
  item: Item
  choiceIds: string[]
  quantity: number
}

export const imageUrl = (id: string) => `/api/images/${id}`

export function unitPrice(line: { item: Item; choiceIds: string[] }): number {
  const extra = line.item.optionGroups.flatMap(g => g.choices).filter(c => line.choiceIds.includes(c.id))
  return line.item.priceYen + extra.reduce((s, c) => s + c.priceDeltaYen, 0)
}

export function choiceNames(line: { item: Item; choiceIds: string[] }): string {
  return line.item.optionGroups
    .flatMap(g => g.choices)
    .filter(c => line.choiceIds.includes(c.id))
    .map(c => c.name)
    .join('・')
}

export function cartTotal(cart: CartLine[]): number {
  return cart.reduce((s, l) => s + unitPrice(l) * l.quantity, 0)
}

export function cartCount(cart: CartLine[]): number {
  return cart.reduce((s, l) => s + l.quantity, 0)
}

/** 同じ商品・同じオプションはまとめる */
export function addToCart(cart: CartLine[], item: Item, choiceIds: string[], quantity: number): CartLine[] {
  const k = `${item.id}|${[...choiceIds].sort().join(',')}`
  const found = cart.find(l => l.key === k)
  if (found) return cart.map(l => (l.key === k ? { ...l, quantity: Math.min(l.quantity + quantity, 99) } : l))
  return [...cart, { key: k, item, choiceIds, quantity }]
}

export function toRequestLines(cart: CartLine[]) {
  return cart.map(l => ({ menuItemId: l.item.id, quantity: l.quantity, choiceIds: l.choiceIds }))
}

export function MenuView({ categories, onPick, compact }: { categories: Category[]; onPick: (item: Item) => void; compact?: boolean }) {
  const recommended = useMemo(() => categories.flatMap(c => c.items).filter(i => i.isRecommended), [categories])
  const sections = recommended.length ? [{ id: '__rec', name: 'おすすめ', items: recommended }, ...categories] : categories
  const [active, setActive] = useState<string>(sections[0]?.id ?? '')
  const jump = (id: string) => {
    setActive(id)
    document.getElementById(`cat-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }
  if (categories.length === 0) return <div class="card muted">いま注文できるメニューはありません。</div>
  return (
    <div>
      <div class="sticky-top">
        <div class="cat-tabs">
          {sections.map(s => (
            <button key={s.id} class={active === s.id ? 'active' : ''} onClick={() => jump(s.id)}>
              {s.name}
            </button>
          ))}
        </div>
      </div>
      {sections.map(s => (
        <section key={s.id} id={`cat-${s.id}`} style={{ scrollMarginTop: '56px' }}>
          <h2>{s.name}</h2>
          <div class="menu-list">
            {s.items.map(i => {
              const disabled = i.soldOut || !i.availableNow
              return (
                <button key={i.id} class={`menu-item ${disabled ? 'disabled' : ''}`} disabled={disabled} onClick={() => onPick(i)}>
                  {!compact && (i.imageId ? <img src={imageUrl(i.imageId)} alt="" loading="lazy" /> : <div class="noimg" />)}
                  <div class="body">
                    <div class="name">{i.name}</div>
                    <div>
                      {i.soldOut && <span class="tag soldout">売り切れ</span>}
                      {!i.soldOut && !i.availableNow && (
                        <span class="tag gray">
                          {i.availableFrom ?? ''}〜{i.availableTo ?? ''}
                        </span>
                      )}
                      {i.isRecommended && s.id !== '__rec' && <span class="tag">おすすめ</span>}
                    </div>
                    {!compact && i.description && <div class="desc">{i.description}</div>}
                    <div class="price">{yen(i.priceYen)}</div>
                  </div>
                </button>
              )
            })}
          </div>
        </section>
      ))}
    </div>
  )
}

/** 商品を選んだときの画面: オプションと数量 */
export function ItemDialog({
  item,
  onClose,
  onAdd,
  initialQuantity = 1,
}: {
  item: Item
  onClose: () => void
  onAdd: (choiceIds: string[], quantity: number) => void
  initialQuantity?: number
}) {
  const [picked, setPicked] = useState<Record<string, string[]>>(() => {
    // 必須で1つだけ選ぶものは、最初の選べる選択肢を選んでおく
    const init: Record<string, string[]> = {}
    for (const g of item.optionGroups) {
      const first = g.choices.find(c => !c.soldOut)
      init[g.id] = g.minSelect === 1 && g.maxSelect === 1 && first ? [first.id] : []
    }
    return init
  })
  const [qty, setQty] = useState(initialQuantity)
  const choiceIds = Object.values(picked).flat()
  const missing = item.optionGroups.filter(g => (picked[g.id]?.length ?? 0) < g.minSelect)
  const toggle = (g: Group, c: Choice) => {
    setPicked(p => {
      const cur = p[g.id] ?? []
      if (g.maxSelect === 1) return { ...p, [g.id]: cur.includes(c.id) && g.minSelect === 0 ? [] : [c.id] }
      if (cur.includes(c.id)) return { ...p, [g.id]: cur.filter(x => x !== c.id) }
      if (cur.length >= g.maxSelect) return p
      return { ...p, [g.id]: [...cur, c.id] }
    })
  }
  const price = unitPrice({ item, choiceIds })
  return (
    <div class="modal-back" onClick={e => e.target === e.currentTarget && onClose()}>
      <div class="modal" role="dialog" aria-label={item.name}>
        {item.imageId && <img class="hero" src={imageUrl(item.imageId)} alt="" />}
        <h2 style={{ marginTop: 10 }}>{item.name}</h2>
        {item.description && <p class="muted" style={{ whiteSpace: 'pre-wrap' }}>{item.description}</p>}
        {item.allergens.length > 0 && <p class="muted">アレルギー: {item.allergens.join('・')}</p>}
        {item.optionGroups.map(g => (
          <div key={g.id}>
            <h3>
              {g.name}{' '}
              <span class="muted">
                {g.minSelect > 0 ? '必須' : '任意'}
                {g.maxSelect > 1 ? `・${g.maxSelect}つまで` : ''}
              </span>
            </h3>
            {g.choices.map(c => (
              <label class="choice" key={c.id}>
                <input
                  type={g.maxSelect === 1 ? 'radio' : 'checkbox'}
                  name={g.id}
                  disabled={c.soldOut}
                  checked={picked[g.id]?.includes(c.id) ?? false}
                  onChange={() => toggle(g, c)}
                />
                <span class="grow">
                  {c.name}
                  {c.soldOut && <span class="tag soldout" style={{ marginLeft: 6 }}>売り切れ</span>}
                </span>
                {c.priceDeltaYen > 0 && <span>+{yen(c.priceDeltaYen)}</span>}
              </label>
            ))}
          </div>
        ))}
        <div class="row" style={{ marginTop: 16 }}>
          <div class="qty">
            <button onClick={() => setQty(q => Math.max(1, q - 1))} aria-label="減らす">
              −
            </button>
            <span class="n">{qty}</span>
            <button onClick={() => setQty(q => Math.min(99, q + 1))} aria-label="増やす">
              ＋
            </button>
          </div>
          <div class="grow" />
          <button onClick={onClose}>閉じる</button>
        </div>
        <p />
        <button class="primary block" disabled={missing.length > 0} onClick={() => onAdd(choiceIds, qty)}>
          {missing.length > 0 ? `「${missing[0].name}」を選んでください` : `カートに入れる（${yen(price * qty)}）`}
        </button>
      </div>
    </div>
  )
}

/** カートの中身。数量の変更と削除 */
export function CartList({ cart, setCart }: { cart: CartLine[]; setCart: (c: CartLine[]) => void }) {
  if (cart.length === 0) return <p class="muted">カートは空です。</p>
  return (
    <div>
      {cart.map(l => (
        <div class="line" key={l.key}>
          <div class="grow">
            <div>{l.item.name}</div>
            {l.choiceIds.length > 0 && <div class="opts">{choiceNames(l)}</div>}
            {l.item.allergens.length > 0 && <div class="muted small-text">アレルギー: {l.item.allergens.join('・')}</div>}
            <div class="muted">{yen(unitPrice(l))}</div>
          </div>
          <div class="qty">
            <button
              class="small"
              onClick={() =>
                setCart(l.quantity <= 1 ? cart.filter(x => x.key !== l.key) : cart.map(x => (x.key === l.key ? { ...x, quantity: x.quantity - 1 } : x)))
              }
              aria-label="減らす"
            >
              −
            </button>
            <span class="n">{l.quantity}</span>
            <button class="small" onClick={() => setCart(cart.map(x => (x.key === l.key ? { ...x, quantity: Math.min(99, x.quantity + 1) } : x)))} aria-label="増やす">
              ＋
            </button>
          </div>
        </div>
      ))}
      <div class="total-row">
        <span>合計</span>
        <span>{yen(cartTotal(cart))}</span>
      </div>
    </div>
  )
}

export const ORDER_STATUS: Record<string, string> = {
  new: '注文済み',
  accepted: '受付済み',
  cooking: '調理中',
  ready: 'できあがり',
  served: '提供済み',
  cancelled: '取り消し',
}

export function OrderStatusBadge({ status, takeout }: { status: string; takeout?: boolean }) {
  const label = takeout && status === 'served' ? '受け渡し済み' : ORDER_STATUS[status] ?? status
  return <span class={`st st-${status}`}>{label}</span>
}

export interface OrderView {
  id: string
  orderNo: number
  checkId: string
  source: 'customer' | 'staff'
  status: string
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

export function timeHm(iso: string | null | undefined): string {
  if (!iso) return ''
  return new Date(iso).toLocaleTimeString('ja-JP', { timeZone: 'Asia/Tokyo', hour: '2-digit', minute: '2-digit' })
}
