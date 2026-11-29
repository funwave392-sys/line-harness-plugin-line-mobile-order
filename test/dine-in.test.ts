import { describe, expect, it } from 'vitest'
import { joinTable, key, lineUserId, setupStore, tableToken } from './helpers'

describe('店内の注文', () => {
  it('テーブルのQR → 注文。金額はサーバーがメニューから計算する（画面の金額は使わない）', async () => {
    const { t, ids, choice } = await setupStore()
    const { bearer, table } = await joinTable(t, 1, ids.table1)
    const res = await t.call('/api/table/orders', {
      bearer,
      table,
      key: key(),
      json: {
        lines: [
          { menuItemId: ids.karaage, quantity: 2, choiceIds: [choice(ids.karaage, '大盛り'), choice(ids.karaage, '温玉')], priceYen: 1 },
          { menuItemId: ids.beer, quantity: 1 },
        ],
        totalYen: 1,
      },
    })
    expect(res.subtotalYen).toBe((980 + 100 + 80) * 2 + 600)
    const view = await t.call('/api/table/check', { bearer, table })
    expect(view.check.tableLabel).toBe('A1')
    expect(view.check.totalYen).toBe(2920)
    expect(view.orders[0].items[0].options.map((o: any) => o.choice)).toEqual(['大盛り', '温玉'])
    expect(view.orders[0].mine).toBe(true)
  })

  it('同じテーブルの人は同じ伝票にまとまる。ほかの人のテーブルセッションは使えない', async () => {
    const { t, ids, choice } = await setupStore()
    const a = await joinTable(t, 1, ids.table1)
    const b = await joinTable(t, 2, ids.table1)
    await t.call('/api/table/orders', { ...a, key: key(), json: { lines: [{ menuItemId: ids.beer, quantity: 1 }] } })
    await t.call('/api/table/orders', {
      ...b,
      key: key(),
      json: { lines: [{ menuItemId: ids.karaage, quantity: 1, choiceIds: [choice(ids.karaage, '普通')] }] },
    })
    const view = await t.call('/api/table/check', a)
    expect(view.orders).toHaveLength(2)
    expect(view.check.totalYen).toBe(1580)
    expect(view.orders.map((o: any) => o.mine)).toEqual([true, false])
    // 他人のトークンを自分のセッションで使う
    const res = await t.req('/api/table/check', { bearer: a.bearer, table: b.table })
    expect(res.status).toBe(401)
  })

  it('同じ冪等キーの再送は1回だけ。中身が違えば 422', async () => {
    const { t, ids } = await setupStore()
    const s = await joinTable(t, 1, ids.table1)
    const k = key()
    const first = await t.call('/api/table/orders', { ...s, key: k, json: { lines: [{ menuItemId: ids.beer, quantity: 1 }] } })
    const again = await t.call('/api/table/orders', { ...s, key: k, json: { lines: [{ menuItemId: ids.beer, quantity: 1 }] } })
    expect(again.replayed).toBe(true)
    expect(again.orderId).toBe(first.orderId)
    const diff = await t.req('/api/table/orders', { ...s, key: k, json: { lines: [{ menuItemId: ids.beer, quantity: 2 }] } })
    expect(diff.status).toBe(422)
    const view = await t.call('/api/table/check', s)
    expect(view.check.totalYen).toBe(600)
  })

  it('必須のオプション・選びすぎ・売り切れ・販売時間外は断る', async () => {
    const { t, ids, choice } = await setupStore()
    const s = { ...(await joinTable(t, 1, ids.table1)) }
    const order = (lines: unknown) => t.req('/api/table/orders', { ...s, key: key(), json: { lines } })
    expect((await order([{ menuItemId: ids.karaage, quantity: 1 }])).status).toBe(400)
    expect(
      (await order([{ menuItemId: ids.karaage, quantity: 1, choiceIds: [choice(ids.karaage, '普通'), choice(ids.karaage, '大盛り')] }])).status,
    ).toBe(400)
    await t.call('/api/staff/sold-out', { cookie: t.staffCookie, json: { menuItemId: ids.beer, soldOut: true } })
    const sold = await order([{ menuItemId: ids.beer, quantity: 1 }])
    expect(sold.status).toBe(409)
    expect(((await sold.json()) as any).error.code).toBe('sold_out')
    // ランチ丼は 11:00〜14:00。15:00 に注文
    t.clock.now = new Date('2026-11-16T06:00:00.000Z')
    Object.assign(s, await joinTable(t, 1, ids.table1)) // 時間がたったので開き直す
    const late = await order([{ menuItemId: ids.lunch, quantity: 1 }])
    expect(((await late.json()) as any).error.code).toBe('outside_item_hours')
    expect(await t.call('/api/table/check', s).then(v => v.check.totalYen)).toBe(0)
  })

  it('メニューを保存し直しても、カートの選択肢は使える。消えた選択肢は「変わりました」と伝える', async () => {
    const { t, ids, choice } = await setupStore()
    const s = await joinTable(t, 1, ids.table1)
    const normal = choice(ids.karaage, '普通')
    const large = choice(ids.karaage, '大盛り')
    const item = (await t.call('/api/admin/menu', { cookie: t.ownerCookie })).categories.flatMap((c: any) => c.items).find((i: any) => i.id === ids.karaage)
    // 管理画面と同じように、読み込んだ内容をそのまま保存（「大盛り」は外す）
    item.optionGroups[0].choices = item.optionGroups[0].choices.filter((c: any) => c.id !== large)
    await t.call(`/api/admin/items/${ids.karaage}`, { cookie: t.ownerCookie, method: 'PUT', json: item })
    const ok = await t.req('/api/table/orders', { ...s, key: key(), json: { lines: [{ menuItemId: ids.karaage, quantity: 1, choiceIds: [normal] }] } })
    expect(ok.status).toBe(200)
    const gone = await t.req('/api/table/orders', { ...s, key: key(), json: { lines: [{ menuItemId: ids.karaage, quantity: 1, choiceIds: [large] }] } })
    expect(((await gone.json()) as any).error.code).toBe('item_unavailable')
  })

  it('QRを作り直すと古いQRは使えない。署名を変えたQRも使えない', async () => {
    const { t, ids } = await setupStore()
    const bearer = await t.session(1)
    const old = await tableToken(t, ids.table1)
    await t.call(`/api/admin/tables/${ids.table1}/rotate-qr`, { cookie: t.ownerCookie, json: {} })
    expect((await t.req('/api/table/join', { bearer, json: { tableToken: old } })).status).toBe(400)
    const forged = old.replace(ids.table1, ids.table2)
    expect((await t.req('/api/table/join', { bearer, json: { tableToken: forged } })).status).toBe(400)
    const fresh = await tableToken(t, ids.table1)
    expect((await t.req('/api/table/join', { bearer, json: { tableToken: fresh } })).status).toBe(200)
  })

  it('テイクアウトのみのお店では、店内の注文はできない', async () => {
    const { t, ids } = await setupStore('takeout')
    const bearer = await t.session(1)
    const res = await t.req('/api/table/join', { bearer, json: { tableToken: await tableToken(t, ids.table1) } })
    expect(res.status).toBe(400)
    expect(((await res.json()) as any).error.message).toContain('店内')
  })

  it('最初の設定が済むまでは注文できない', async () => {
    const { t, ids } = await setupStore()
    await t.db.prepare("DELETE FROM settings WHERE key = 'config'").run()
    const bearer = await t.session(1)
    const res = await t.req('/api/table/join', { bearer, json: { tableToken: await tableToken(t, ids.table1) } })
    expect(res.status).toBe(400)
  })

  it('受付停止・ラストオーダー後はお客さまは注文できない（スタッフは入力できる）', async () => {
    const { t, ids } = await setupStore()
    const s = await joinTable(t, 1, ids.table1)
    await t.call('/api/staff/pause', { cookie: t.staffCookie, json: { paused: true } })
    const res = await t.req('/api/table/orders', { ...s, key: key(), json: { lines: [{ menuItemId: ids.beer, quantity: 1 }] } })
    expect(((await res.json()) as any).error.code).toBe('not_accepting')
    const staff = await t.req('/api/staff/orders', {
      cookie: t.staffCookie,
      key: key(),
      json: { kind: 'dine_in', tableId: ids.table1, lines: [{ menuItemId: ids.beer, quantity: 1 }] },
    })
    expect(staff.status).toBe(200)
    await t.call('/api/staff/pause', { cookie: t.staffCookie, json: { paused: false } })
    t.clock.now = new Date('2026-11-16T11:45:00.000Z') // 20:45（ラストオーダー 20:30 の後）
    Object.assign(s, await joinTable(t, 1, ids.table1)) // 伝票が開いていれば、ラストオーダー後でも席には着ける
    const lo = await t.req('/api/table/orders', { ...s, key: key(), json: { lines: [{ menuItemId: ids.beer, quantity: 1 }] } })
    expect(((await lo.json()) as any).error.code).toBe('not_accepting')
  })

  it('会計が済んだ伝票には注文できない。次にQRを読むと新しい伝票になる', async () => {
    const { t, ids } = await setupStore()
    const s = await joinTable(t, 1, ids.table1)
    const r = await t.call('/api/table/orders', { ...s, key: key(), json: { lines: [{ menuItemId: ids.beer, quantity: 1 }] } })
    await t.call(`/api/staff/checks/${r.checkId}/pay`, { cookie: t.staffCookie, json: { expectedSubtotalYen: 600, paymentMethod: 'cash' } })
    const after = await t.req('/api/table/orders', { ...s, key: key(), json: { lines: [{ menuItemId: ids.beer, quantity: 1 }] } })
    expect(((await after.json()) as any).error.code).toBe('check_closed')
    const again = await joinTable(t, 1, ids.table1)
    const r2 = await t.call('/api/table/orders', { ...again, key: key(), json: { lines: [{ menuItemId: ids.beer, quantity: 1 }] } })
    expect(r2.checkId).not.toBe(r.checkId)
    expect(r2.checkNo).toBe(r.checkNo + 1)
  })

  it('LINEの検証に通らないIDトークンではログインできない', async () => {
    const { t } = await setupStore()
    const res = await t.req('/api/liff/session', { json: { idToken: `bad:${lineUserId(1)}` } })
    expect(res.status).toBe(401)
    const noSession = await t.req('/api/table/join', { json: { tableToken: 'x' } })
    expect(noSession.status).toBe(401)
  })
})
