import { describe, expect, it } from 'vitest'
import { splitCheck, taxIncluded } from '../src/domain/accounting'
import { key, setupStore } from './helpers'

/** 店内（唐揚げ定食＋生ビール、現金）と、テイクアウト（唐揚げ定食＋持ち帰りのお酒、カード・値引き100円）の1日 */
async function oneDay() {
  const s = await setupStore()
  const { t, ids, choice } = s
  const owner = { cookie: t.ownerCookie }
  // 飲食料品ではない（テイクアウトでも 10%）
  const sake = (await t.call('/api/admin/items', { ...owner, json: { categoryId: ids.drink, name: '地酒（持ち帰り）', priceYen: 500, reducedTax: false } })).id as string

  const dine = await t.call('/api/staff/orders', {
    cookie: t.staffCookie,
    key: key(),
    json: {
      kind: 'dine_in',
      tableId: ids.table1,
      lines: [
        { menuItemId: ids.karaage, quantity: 1, choiceIds: [choice(ids.karaage, '普通')] },
        { menuItemId: ids.beer, quantity: 1 },
      ],
    },
  })
  const slots = (await t.call('/api/takeout/slots')).slots
  const take = await t.call('/api/staff/orders', {
    cookie: t.staffCookie,
    key: key(),
    json: {
      kind: 'takeout',
      pickupAt: slots[0].at,
      customerName: '山田',
      lines: [
        { menuItemId: ids.karaage, quantity: 1, choiceIds: [choice(ids.karaage, '普通')] },
        { menuItemId: sake, quantity: 1 },
      ],
    },
  })
  await t.call(`/api/staff/checks/${dine.checkId}/pay`, { cookie: t.staffCookie, json: { expectedSubtotalYen: 1580, paymentMethod: 'cash' } })
  await t.call(`/api/staff/checks/${take.checkId}/pay`, { cookie: t.staffCookie, json: { expectedSubtotalYen: 1480, discountYen: 100, paymentMethod: 'card' } })
  const date = (await t.call(`/api/admin/checks/${dine.checkId}`, owner)).check.businessDate as string
  return { ...s, owner, dine, take, date }
}

describe('日計と会計ソフトの CSV', () => {
  it('値引きは税率ごとの金額の割合で分け、端数は 10% 側に寄せる', () => {
    expect(splitCheck(1480, 100, 980)).toEqual({ 8: { gross: 980, discount: 66, net: 914 }, 10: { gross: 500, discount: 34, net: 466 } })
    expect(splitCheck(1000, 1000, 400)[8].net + splitCheck(1000, 1000, 400)[10].net).toBe(0)
    expect(splitCheck(0, 0, 0)[10].net).toBe(0)
    expect(taxIncluded(2046, 10)).toBe(186)
    expect(taxIncluded(914, 8)).toBe(67)
  })

  it('税率別・支払い方法別に集計する（テイクアウトの飲食料品は 8%、お酒と店内は 10%）', async () => {
    const { t, owner, date } = await oneDay()
    const r = await t.call(`/api/admin/accounting/daily?from=${date}&to=${date}`, owner)
    expect(r.days).toHaveLength(1)
    const d = r.days[0]
    expect(d.checks).toBe(2)
    expect(d.totalYen).toBe(2960)
    expect(d.discountYen).toBe(100)
    expect(d.rates['10']).toEqual({ grossYen: 2080, discountYen: 34, netYen: 2046, taxYen: 186 })
    expect(d.rates['8']).toEqual({ grossYen: 980, discountYen: 66, netYen: 914, taxYen: 67 })
    expect(d.methods.cash).toEqual({ checks: 1, amountYen: 1580 })
    expect(d.methods.card).toEqual({ checks: 1, amountYen: 1380 })
    expect(d.rates['10'].netYen + d.rates['8'].netYen).toBe(d.totalYen)
  })

  it('freee 用 CSV: 1日1伝票。借方は支払い方法ごと、貸方は税率ごとの売上高', async () => {
    const { t, owner, date } = await oneDay()
    const res = await t.req(`/api/admin/accounting/daily.csv?from=${date}&to=${date}&format=freee`, owner)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-disposition')).toContain(`zerdy-nikkei-freee-${date}_${date}.csv`)
    const bytes = new Uint8Array(await res.arrayBuffer())
    expect([...bytes.slice(0, 3)]).not.toEqual([0xef, 0xbb, 0xbf])
    const text = new TextDecoder().decode(bytes)
    const lines = text.trim().split('\r\n')
    expect(lines[0]).toBe('[表題行],日付,伝票番号,借方勘定科目,借方補助科目,借方金額,借方税区分,借方税額,貸方勘定科目,貸方補助科目,貸方金額,貸方税区分,貸方税額,摘要')
    const slash = date.replace(/-/g, '/')
    const no = date.replace(/-/g, '')
    expect(lines.slice(1)).toEqual([
      `[明細行],${slash},${no},現金,,1580,対象外,0,売上高,,2046,課税売上10%,186,Zerdy 日計 ${date}（会計2件）`,
      `[明細行],${slash},${no},売掛金,クレジットカード,1380,対象外,0,売上高,,914,課税売上8%（軽）,67,Zerdy 日計 ${date}（会計2件）`,
    ])
  })

  it('マネーフォワード用 CSV と、Excel 用の日計 CSV', async () => {
    const { t, owner, date } = await oneDay()
    const bom = async (r: Response) => {
      const b = new Uint8Array(await r.arrayBuffer())
      expect([...b.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf])
      return new TextDecoder().decode(b.slice(3))
    }
    const mf = await bom(await t.req(`/api/admin/accounting/daily.csv?from=${date}&to=${date}&format=mf`, owner))
    const mfLines = mf.trim().split('\r\n')
    expect(mfLines[0].split(',')).toHaveLength(27)
    expect(mfLines[0].startsWith('取引No,取引日,借方勘定科目,借方補助科目,借方部門,借方取引先,借方税区分,借方インボイス,借方金額(円),借方税額,貸方勘定科目')).toBe(true)
    expect(mfLines[1]).toContain(',現金,,,,対象外,,1580,,売上高,,,,課税売上 10%,,2046,,')
    expect(mfLines[2]).toContain(',売掛金,クレジットカード,,,対象外,,1380,,売上高,,,,課税売上 (軽)8%,,914,,')

    const sum = await bom(await t.req(`/api/admin/accounting/daily.csv?from=${date}&to=${date}`, owner))
    const [head, row] = sum.trim().split('\r\n')
    expect(head).toContain('売上合計（税込）')
    expect(row.split(',').slice(0, 10)).toEqual([date, '2', '2960', '2046', '186', '914', '67', '100', '1580', '1380'])
  })

  it('返金した伝票は売上に入れず、別に数える', async () => {
    const { t, owner, take, date } = await oneDay()
    await t.call(`/api/admin/checks/${take.checkId}/refund`, { ...owner, json: { reason: '作り間違い' } })
    const d = (await t.call(`/api/admin/accounting/daily?from=${date}&to=${date}`, owner)).days[0]
    expect(d.totalYen).toBe(1580)
    expect(d.rates['8'].netYen).toBe(0)
    expect(d.refunded).toEqual({ checks: 1, amountYen: 1380 })
  })

  it('支払い方法なしの会計はできない。オーナーは会計後に直せる（スタッフは不可）', async () => {
    const { t, ids } = await setupStore()
    const o = await t.call('/api/staff/orders', {
      cookie: t.staffCookie,
      key: key(),
      json: { kind: 'dine_in', tableId: ids.table1, lines: [{ menuItemId: ids.beer, quantity: 1 }] },
    })
    const bad = await t.req(`/api/staff/checks/${o.checkId}/pay`, { cookie: t.staffCookie, json: { expectedSubtotalYen: 600 } })
    expect(bad.status).toBe(400)
    expect(((await bad.json()) as any).error.code).toBe('payment_method_required')
    const wrong = await t.req(`/api/staff/checks/${o.checkId}/pay`, { cookie: t.staffCookie, json: { expectedSubtotalYen: 600, paymentMethod: 'bitcoin' } })
    expect(wrong.status).toBe(400)
    await t.call(`/api/staff/checks/${o.checkId}/pay`, { cookie: t.staffCookie, json: { expectedSubtotalYen: 600, paymentMethod: 'cash' } })

    const byStaff = await t.req(`/api/admin/checks/${o.checkId}/payment-method`, { cookie: t.staffCookie, json: { paymentMethod: 'qr' } })
    expect(byStaff.status).toBe(403)
    await t.call(`/api/admin/checks/${o.checkId}/payment-method`, { cookie: t.ownerCookie, json: { paymentMethod: 'qr' } })
    const view = await t.call(`/api/admin/checks/${o.checkId}`, { cookie: t.ownerCookie })
    expect(view.check.paymentMethod).toBe('qr')
    const log = await t.db.prepare("SELECT detail FROM audit_logs WHERE action = 'check.payment_method'").first<{ detail: string }>()
    expect(JSON.parse(log!.detail)).toEqual({ from: 'cash', to: 'qr' })
  })

  it('注文した時点の税率が残る（あとで商品の設定を変えても、過去の伝票は変わらない）', async () => {
    const { t, owner, date, ids } = await oneDay()
    const item = (await t.call('/api/admin/menu', owner)).categories.flatMap((c: any) => c.items).find((i: any) => i.id === ids.karaage)
    expect(item.reducedTax).toBe(true)
    await t.call(`/api/admin/items/${ids.karaage}`, { ...owner, method: 'PUT', json: { ...item, reducedTax: false } })
    const d = (await t.call(`/api/admin/accounting/daily?from=${date}&to=${date}`, owner)).days[0]
    expect(d.rates['8'].netYen).toBe(914)
  })

  it('期間の誤り・長すぎる期間・知らない形式はエラー。書き出しは操作ログに残る', async () => {
    const { t, owner, date } = await oneDay()
    expect((await t.req('/api/admin/accounting/daily?from=2026-02-01&to=2026-01-01', owner)).status).toBe(400)
    expect((await t.req('/api/admin/accounting/daily?from=2024-01-01&to=2026-01-01', owner)).status).toBe(400)
    expect((await t.req(`/api/admin/accounting/daily.csv?from=${date}&to=${date}&format=yayoi`, owner)).status).toBe(400)
    expect((await t.req(`/api/admin/accounting/daily.csv?from=${date}&to=${date}`, { cookie: t.staffCookie })).status).toBe(403)
    await t.req(`/api/admin/accounting/daily.csv?from=${date}&to=${date}&format=freee`, owner)
    const log = await t.db.prepare("SELECT target_id FROM audit_logs WHERE action = 'accounting.export'").first<{ target_id: string }>()
    expect(log!.target_id).toBe('freee')
  })
})
