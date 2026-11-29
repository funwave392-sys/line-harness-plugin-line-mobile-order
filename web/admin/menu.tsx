/** 管理画面: メニュー（カテゴリ・商品・写真・オプション） */
import { useState } from 'preact/hooks'
import { api, yen } from '../shared/api'
import { imageUrl } from '../shared/menu'
import { ErrorBox, errText, useApi } from '../shared/ui'

interface ChoiceIn {
  name: string
  priceDeltaYen: number
  soldOut: boolean
}
interface GroupIn {
  name: string
  minSelect: number
  maxSelect: number
  choices: ChoiceIn[]
}
interface ItemIn {
  id?: string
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
  optionGroups: GroupIn[]
  soldOut?: boolean
}
interface Cat {
  id: string
  name: string
  sortOrder: number
  isActive: boolean
  items: ItemIn[]
}

/** 写真を縮小してJPEGにする（長い辺 1200px、1MB以下） */
async function shrink(file: File): Promise<Blob> {
  const bmp = await createImageBitmap(file)
  const scale = Math.min(1, 1200 / Math.max(bmp.width, bmp.height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(bmp.width * scale)
  canvas.height = Math.round(bmp.height * scale)
  canvas.getContext('2d')!.drawImage(bmp, 0, 0, canvas.width, canvas.height)
  for (const q of [0.85, 0.7, 0.55, 0.4]) {
    const blob = await new Promise<Blob | null>(r => canvas.toBlob(r, 'image/jpeg', q))
    if (blob && blob.size <= 1_000_000) return blob
  }
  throw new Error('写真を1MB以下にできませんでした。別の写真をお試しください。')
}

async function uploadImage(file: File): Promise<string> {
  const blob = await shrink(file)
  const res = await fetch('/api/admin/images', { method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body: blob, credentials: 'same-origin' })
  const data = (await res.json().catch(() => ({}))) as any
  if (!res.ok) throw new Error(data.error?.message ?? `アップロードに失敗しました（${res.status}）`)
  return data.id
}

function ItemForm({ initial, cats, allergens, onSaved, onCancel }: { initial: ItemIn; cats: Cat[]; allergens: string[]; onSaved: () => void; onCancel: () => void }) {
  const [v, setV] = useState<ItemIn>(initial)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const set = <K extends keyof ItemIn>(k: K, val: ItemIn[K]) => setV(x => ({ ...x, [k]: val }))
  const setGroup = (gi: number, g: Partial<GroupIn>) => set('optionGroups', v.optionGroups.map((x, i) => (i === gi ? { ...x, ...g } : x)))
  const save = async () => {
    setBusy(true)
    setError(null)
    try {
      const body = { ...v, availableFrom: v.availableFrom || null, availableTo: v.availableTo || null }
      if (v.id) await api(`/admin/items/${v.id}`, { method: 'PUT', body })
      else await api('/admin/items', { body })
      onSaved()
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div class="card">
      <h3 style={{ marginTop: 0 }}>{v.id ? '商品を編集' : '商品を追加'}</h3>
      <label>カテゴリ</label>
      <select value={v.categoryId} onChange={e => set('categoryId', (e.target as HTMLSelectElement).value)}>
        {cats.map(c => (
          <option key={c.id} value={c.id}>
            {c.name}
          </option>
        ))}
      </select>
      <label>商品名</label>
      <input value={v.name} maxLength={60} onInput={e => set('name', (e.target as HTMLInputElement).value)} />
      <label>価格（税込・円）</label>
      <input type="number" inputMode="numeric" min={0} value={v.priceYen} onInput={e => set('priceYen', Number((e.target as HTMLInputElement).value))} />
      <label>説明（任意）</label>
      <textarea maxLength={500} value={v.description} onInput={e => set('description', (e.target as HTMLTextAreaElement).value)} />
      <label>写真</label>
      <div class="row">
        {v.imageId && <img src={imageUrl(v.imageId)} alt="" style={{ width: 96, height: 96, objectFit: 'cover', borderRadius: 10 }} />}
        <input
          type="file"
          accept="image/*"
          onChange={async e => {
            const f = (e.target as HTMLInputElement).files?.[0]
            if (!f) return
            setBusy(true)
            try {
              set('imageId', await uploadImage(f))
            } catch (err) {
              setError(errText(err))
            } finally {
              setBusy(false)
            }
          }}
        />
        {v.imageId && (
          <button class="small" onClick={() => set('imageId', null)}>
            写真を外す
          </button>
        )}
      </div>
      <label>出す場所</label>
      <div class="row">
        <label class="choice">
          <input type="checkbox" checked={v.forDineIn} onChange={e => set('forDineIn', (e.target as HTMLInputElement).checked)} /> 店内
        </label>
        <label class="choice">
          <input type="checkbox" checked={v.forTakeout} onChange={e => set('forTakeout', (e.target as HTMLInputElement).checked)} /> テイクアウト
        </label>
        <label class="choice">
          <input type="checkbox" checked={v.isRecommended} onChange={e => set('isRecommended', (e.target as HTMLInputElement).checked)} /> おすすめ
        </label>
        <label class="choice">
          <input type="checkbox" checked={v.isActive} onChange={e => set('isActive', (e.target as HTMLInputElement).checked)} /> 販売する
        </label>
      </div>
      {v.forTakeout && (
        <>
          <label>消費税（テイクアウトのとき）</label>
          <label class="choice">
            <input type="checkbox" checked={v.reducedTax} onChange={e => set('reducedTax', (e.target as HTMLInputElement).checked)} /> 飲食料品（軽減税率 8%）
          </label>
          <p class="muted" style={{ margin: '4px 0 0' }}>
            お酒・グッズなど飲食料品でないものは、チェックを外してください（テイクアウトでも 10%）。店内で出すときは、いつも 10% です。
          </p>
        </>
      )}
      <label>販売する時間帯（空なら終日。例: 11:00〜14:00）</label>
      <div class="row">
        <input type="time" style={{ width: 140 }} value={v.availableFrom ?? ''} onInput={e => set('availableFrom', (e.target as HTMLInputElement).value || null)} />
        〜
        <input type="time" style={{ width: 140 }} value={v.availableTo ?? ''} onInput={e => set('availableTo', (e.target as HTMLInputElement).value || null)} />
      </div>
      <label>アレルギー表示</label>
      <div class="row">
        {allergens.map(a => (
          <label class="choice" key={a}>
            <input
              type="checkbox"
              checked={v.allergens.includes(a)}
              onChange={e => set('allergens', (e.target as HTMLInputElement).checked ? [...v.allergens, a] : v.allergens.filter(x => x !== a))}
            />
            {a}
          </label>
        ))}
      </div>
      <label>並び順（小さいほど上）</label>
      <input type="number" min={0} value={v.sortOrder} onInput={e => set('sortOrder', Number((e.target as HTMLInputElement).value))} />

      <h3>オプション（サイズ・トッピングなど）</h3>
      {v.optionGroups.map((g, gi) => (
        <div class="card" key={gi} style={{ background: '#fafbfc' }}>
          <div class="row">
            <input class="grow" placeholder="オプション名（例: サイズ）" value={g.name} onInput={e => setGroup(gi, { name: (e.target as HTMLInputElement).value })} />
            <button class="small danger" onClick={() => set('optionGroups', v.optionGroups.filter((_, i) => i !== gi))}>
              削除
            </button>
          </div>
          <div class="row">
            <label class="choice">
              <input type="checkbox" checked={g.minSelect > 0} onChange={e => setGroup(gi, { minSelect: (e.target as HTMLInputElement).checked ? 1 : 0 })} /> 必須
            </label>
            <span class="muted">選べる数</span>
            <input type="number" min={1} max={20} style={{ width: 80 }} value={g.maxSelect} onInput={e => setGroup(gi, { maxSelect: Number((e.target as HTMLInputElement).value) })} />
          </div>
          {g.choices.map((c, ci) => (
            <div class="row" key={ci} style={{ marginTop: 6 }}>
              <input
                class="grow"
                placeholder="選択肢（例: 大盛り）"
                value={c.name}
                onInput={e => setGroup(gi, { choices: g.choices.map((x, i) => (i === ci ? { ...x, name: (e.target as HTMLInputElement).value } : x)) })}
              />
              <span>+</span>
              <input
                type="number"
                min={0}
                style={{ width: 100 }}
                value={c.priceDeltaYen}
                onInput={e => setGroup(gi, { choices: g.choices.map((x, i) => (i === ci ? { ...x, priceDeltaYen: Number((e.target as HTMLInputElement).value) } : x)) })}
              />
              <span>円</span>
              <button class="small" onClick={() => setGroup(gi, { choices: g.choices.filter((_, i) => i !== ci) })}>
                ×
              </button>
            </div>
          ))}
          <p />
          <button class="small" onClick={() => setGroup(gi, { choices: [...g.choices, { name: '', priceDeltaYen: 0, soldOut: false }] })}>
            ＋ 選択肢
          </button>
        </div>
      ))}
      <button
        class="small"
        onClick={() => set('optionGroups', [...v.optionGroups, { name: '', minSelect: 0, maxSelect: 1, choices: [{ name: '', priceDeltaYen: 0, soldOut: false }] }])}
      >
        ＋ オプションを追加
      </button>
      <ErrorBox error={error} />
      <p />
      <div class="row">
        <button class="primary" disabled={busy || !v.name || !v.categoryId} onClick={save}>
          保存
        </button>
        <button onClick={onCancel}>やめる</button>
      </div>
    </div>
  )
}

export function MenuPage() {
  const { data, error, reload } = useApi<{ categories: Cat[] }>('/admin/menu')
  const cfg = useApi<{ allergens: string[] }>('/admin/config')
  const [editing, setEditing] = useState<ItemIn | null>(null)
  const [catName, setCatName] = useState('')
  const [msg, setMsg] = useState<string | null>(null)
  if (!data) return <ErrorBox error={error} />
  const cats = data.categories
  const blank = (categoryId: string): ItemIn => ({
    categoryId,
    name: '',
    description: '',
    priceYen: 0,
    imageId: null,
    allergens: [],
    isRecommended: false,
    forDineIn: true,
    forTakeout: true,
    reducedTax: true,
    availableFrom: null,
    availableTo: null,
    isActive: true,
    sortOrder: 0,
    optionGroups: [],
  })
  if (editing) {
    return (
      <ItemForm
        initial={editing}
        cats={cats}
        allergens={cfg.data?.allergens ?? []}
        onCancel={() => setEditing(null)}
        onSaved={() => {
          setEditing(null)
          void reload()
        }}
      />
    )
  }
  return (
    <div>
      <div class="card">
        <h3 style={{ marginTop: 0 }}>カテゴリを追加</h3>
        <div class="row">
          <input class="grow" placeholder="例: お食事、ドリンク" value={catName} maxLength={40} onInput={e => setCatName((e.target as HTMLInputElement).value)} />
          <button
            class="primary"
            disabled={!catName.trim()}
            onClick={async () => {
              try {
                await api('/admin/categories', { body: { name: catName, sortOrder: cats.length + 1 } })
                setCatName('')
                void reload()
              } catch (e) {
                setMsg(errText(e))
              }
            }}
          >
            追加
          </button>
        </div>
        <ErrorBox error={msg} />
      </div>
      {cats.map(c => (
        <div key={c.id}>
          <h2 class="row">
            <span class="grow">
              {c.name} {!c.isActive && <span class="tag gray">非表示</span>}
            </span>
            <button
              class="small"
              onClick={async () => {
                const name = prompt('カテゴリ名', c.name)
                if (name === null) return
                const order = prompt('並び順（小さいほど上）', String(c.sortOrder))
                await api(`/admin/categories/${c.id}`, { method: 'PUT', body: { name, sortOrder: Number(order ?? c.sortOrder), isActive: c.isActive } }).catch(e => setMsg(errText(e)))
                void reload()
              }}
            >
              名前・並び順
            </button>
            <button
              class="small"
              onClick={async () => {
                await api(`/admin/categories/${c.id}`, { method: 'PUT', body: { name: c.name, sortOrder: c.sortOrder, isActive: !c.isActive } }).catch(e => setMsg(errText(e)))
                void reload()
              }}
            >
              {c.isActive ? '隠す' : '表示する'}
            </button>
            <button class="small primary" onClick={() => setEditing(blank(c.id))}>
              ＋ 商品
            </button>
          </h2>
          {c.items.length === 0 && <p class="muted">商品がありません。</p>}
          <div class="menu-list">
            {c.items.map(i => (
              <button key={i.id} class={`menu-item ${i.isActive ? '' : 'disabled'}`} onClick={() => setEditing({ ...i })}>
                {i.imageId ? <img src={imageUrl(i.imageId)} alt="" /> : <div class="noimg" />}
                <div class="body">
                  <div class="name">{i.name}</div>
                  <div>
                    {!i.isActive && <span class="tag gray">販売しない</span>}
                    {i.soldOut && <span class="tag soldout">売り切れ</span>}
                    {i.isRecommended && <span class="tag">おすすめ</span>}
                    {!i.forDineIn && <span class="tag gray">持ち帰りのみ</span>}
                    {!i.forTakeout && <span class="tag gray">店内のみ</span>}
                    {i.forTakeout && !i.reducedTax && <span class="tag gray">持帰りも10%</span>}
                    {(i.availableFrom || i.availableTo) && (
                      <span class="tag gray">
                        {i.availableFrom ?? ''}〜{i.availableTo ?? ''}
                      </span>
                    )}
                  </div>
                  <div class="price">{yen(i.priceYen)}</div>
                </div>
              </button>
            ))}
          </div>
        </div>
      ))}
    </div>
  )
}
