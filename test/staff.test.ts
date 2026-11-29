import { describe, expect, it } from 'vitest'
import { joinTable, key, lineUserId, outbox, setupStore } from './helpers'

describe('スタッフ画面', () => {
  it('ハンディ注文はテーブル番号で、お客さまの注文と同じ伝票に入る', async () => {
    const { t, ids, choice } = await setupStore()
    const s = await joinTable(t, 1, ids.table1)
    await t.call('/api/table/orders', { ...s, key: key(), json: { lines: [{ menuItemId: ids.beer, quantity: 1 }] } })
    const r = await t.call('/api/staff/orders', {
      cookie: t.staffCookie,
      key: key(),
      json: { kind: 'dine_in', tableId: ids.table1, lines: [{ menuItemId: ids.karaage, quantity: 1, choiceIds: [choice(ids.karaage, '普通')] }] },
    })
    const board = await t.call('/api/staff/board', { cookie: t.staffCookie })
    expect(board.checks).toHaveLength(1)
    expect(board.checks[0].id).toBe(r.checkId)
    expect(board.checks[0].totalYen).toBe(1580)
    expect(board.orders.map((o: any) => o.source)).toEqual(['customer', 'staff'])
    expect(board.orders[1].staffName).toBe('スタッフ1')
    // 空いているテーブルへのハンディ注文は新しい伝票を開く
    const r2 = await t.call('/api/staff/orders', {
      cookie: t.staffCookie,
      key: key(),
      json: { kind: 'dine_in', tableId: ids.table2, lines: [{ menuItemId: ids.beer, quantity: 2 }] },
    })
    expect(r2.checkId).not.toBe(r.checkId)
  })

  it('注文の状態は前にだけ進む。受付のLINE通知は設定でオンのときだけ', async () => {
    const { t, ids } = await setupStore()
    t.harness.addFriend(lineUserId(1))
    const s = await joinTable(t, 1, ids.table1)
    const o = await t.call('/api/table/orders', { ...s, key: key(), json: { lines: [{ menuItemId: ids.beer, quantity: 1 }] } })
    const st = (status: string) => t.req(`/api/staff/orders/${o.orderId}/status`, { cookie: t.staffCookie, json: { status } })
    expect((await st('accepted')).status).toBe(200)
    expect(t.harness.messages).toHaveLength(0) // 店内の受付通知は既定でオフ（通数の節約）
    expect((await st('ready')).status).toBe(200)
    expect((await st('cooking')).status).toBe(409)
    expect((await st('served')).status).toBe(200)

    await t.call('/api/admin/config', {
      cookie: t.ownerCookie,
      method: 'PUT',
      json: { notify: { dineInAccepted: { enabled: true, text: '{storeName}です。注文{orderNo}を受け付けました（{table}）' } } },
    })
    const o2 = await t.call('/api/table/orders', { ...s, key: key(), json: { lines: [{ menuItemId: ids.beer, quantity: 1 }] } })
    await t.call(`/api/staff/orders/${o2.orderId}/status`, { cookie: t.staffCookie, json: { status: 'accepted' } })
    await t.call(`/api/staff/orders/${o2.orderId}/status`, { cookie: t.staffCookie, json: { status: 'accepted' } })
    expect(t.harness.messages).toHaveLength(1)
    expect(t.harness.messages[0].text).toBe(`テスト食堂です。注文${o2.orderNo}を受け付けました（A1）`)
  })

  it('スタッフが入れた注文には通知を送らない', async () => {
    const { t, ids } = await setupStore()
    await t.call('/api/admin/config', { cookie: t.ownerCookie, method: 'PUT', json: { notify: { dineInAccepted: { enabled: true, text: '受付' } } } })
    const o = await t.call('/api/staff/orders', {
      cookie: t.staffCookie,
      key: key(),
      json: { kind: 'dine_in', tableId: ids.table1, lines: [{ menuItemId: ids.beer, quantity: 1 }] },
    })
    await t.call(`/api/staff/orders/${o.orderId}/status`, { cookie: t.staffCookie, json: { status: 'accepted' } })
    expect(await outbox(t)).toHaveLength(0)
  })

  it('品目・注文の取り消しで伝票の金額が減る。値引きは小計を超えない', async () => {
    const { t, ids, choice } = await setupStore()
    const s = await joinTable(t, 1, ids.table1)
    const o = await t.call('/api/table/orders', {
      ...s,
      key: key(),
      json: { lines: [{ menuItemId: ids.beer, quantity: 2 }, { menuItemId: ids.karaage, quantity: 1, choiceIds: [choice(ids.karaage, '普通')] }] },
    })
    let detail = await t.call(`/api/staff/checks/${o.checkId}`, { cookie: t.staffCookie })
    const beerLine = detail.orders[0].items.find((i: any) => i.name === '生ビール')
    await t.call(`/api/staff/order-items/${beerLine.id}/cancel`, { cookie: t.staffCookie, json: { reason: '入力ミス' } })
    detail = await t.call(`/api/staff/checks/${o.checkId}`, { cookie: t.staffCookie })
    expect(detail.check.subtotalYen).toBe(980)
    expect(detail.orders[0].subtotalYen).toBe(980)
    await t.call(`/api/staff/orders/${o.orderId}/cancel`, { cookie: t.staffCookie, json: { reason: 'お客さまの都合' } })
    detail = await t.call(`/api/staff/checks/${o.checkId}`, { cookie: t.staffCookie })
    expect(detail.check.totalYen).toBe(0)
    expect(detail.orders[0].status).toBe('cancelled')
    const pay = await t.req(`/api/staff/checks/${o.checkId}/pay`, { cookie: t.staffCookie, json: { expectedSubtotalYen: 0, paymentMethod: 'cash', discountYen: 100 } })
    expect(pay.status).toBe(400)
  })

  it('会計: 表示していた小計と違えば止める。会計済みの伝票は取り消せない', async () => {
    const { t, ids } = await setupStore()
    const s = await joinTable(t, 1, ids.table1)
    const o = await t.call('/api/table/orders', { ...s, key: key(), json: { lines: [{ menuItemId: ids.beer, quantity: 1 }] } })
    await t.call('/api/table/orders', { ...s, key: key(), json: { lines: [{ menuItemId: ids.beer, quantity: 1 }] } })
    const stale = await t.req(`/api/staff/checks/${o.checkId}/pay`, { cookie: t.staffCookie, json: { expectedSubtotalYen: 600, paymentMethod: 'cash' } })
    expect(stale.status).toBe(409)
    expect(((await stale.json()) as any).error.subtotalYen).toBe(1200)
    const paid = await t.call(`/api/staff/checks/${o.checkId}/pay`, { cookie: t.staffCookie, json: { expectedSubtotalYen: 1200, paymentMethod: 'cash', discountYen: 200 } })
    expect(paid.totalYen).toBe(1000)
    // 同じ会計の再送は同じ結果
    const again = await t.call(`/api/staff/checks/${o.checkId}/pay`, { cookie: t.staffCookie, json: { expectedSubtotalYen: 1200, paymentMethod: 'cash', discountYen: 200 } })
    expect(again.replayed).toBe(true)
    expect((await t.req(`/api/staff/orders/${o.orderId}/cancel`, { cookie: t.staffCookie, json: { reason: 'x' } })).status).toBe(409)
    expect((await t.req(`/api/staff/checks/${o.checkId}/cancel`, { cookie: t.staffCookie, json: { reason: 'x' } })).status).toBe(409)
    // 先にお会計しても、まだ出していない料理はキッチンに残る
    let board = await t.call('/api/staff/board', { cookie: t.staffCookie })
    expect(board.checks).toHaveLength(1)
    expect(board.checks[0].status).toBe('paid')
    for (const ord of board.orders) {
      await t.call(`/api/staff/orders/${ord.id}/status`, { cookie: t.staffCookie, json: { status: 'served' } })
    }
    board = await t.call('/api/staff/board', { cookie: t.staffCookie })
    expect(board.checks).toHaveLength(0)
  })

  it('席の移動。使用中のテーブルへは移せない', async () => {
    const { t, ids } = await setupStore()
    const a = await joinTable(t, 1, ids.table1)
    const o = await t.call('/api/table/orders', { ...a, key: key(), json: { lines: [{ menuItemId: ids.beer, quantity: 1 }] } })
    await t.call(`/api/staff/checks/${o.checkId}/move`, { cookie: t.staffCookie, json: { tableId: ids.table2 } })
    const view = await t.call('/api/table/check', a)
    expect(view.check.tableLabel).toBe('A2')
    const b = await joinTable(t, 2, ids.table1)
    const view2 = await t.call('/api/table/check', b)
    expect(view2.check.id).not.toBe(o.checkId)
    const res = await t.req(`/api/staff/checks/${o.checkId}/move`, { cookie: t.staffCookie, json: { tableId: ids.table1 } })
    expect(res.status).toBe(409)
  })

  it('権限: スタッフは管理画面・お客さまの一覧を使えない。ログインなしは何もできない', async () => {
    const { t, ids } = await setupStore()
    const s = await joinTable(t, 1, ids.table1)
    await t.call('/api/table/orders', { ...s, key: key(), json: { lines: [{ menuItemId: ids.beer, quantity: 1 }] } })
    expect((await t.req('/api/admin/customers', { cookie: t.staffCookie })).status).toBe(403)
    expect((await t.req('/api/admin/config', { cookie: t.staffCookie })).status).toBe(403)
    expect((await t.req('/api/staff/board')).status).toBe(401)
    const list = await t.call('/api/admin/customers', { cookie: t.ownerCookie })
    expect(list.customers).toHaveLength(1)
    expect(list.customers[0].displayName).toBe('お客さま1')
    // スタッフの伝票画面ではLINEユーザーIDを見せない
    const detail = await t.call(`/api/staff/checks/${list.customers.length && (await t.call('/api/staff/board', { cookie: t.staffCookie })).checks[0].id}`, {
      cookie: t.staffCookie,
    })
    expect(JSON.stringify(detail)).not.toContain(lineUserId(1))
  })

  it('別のオリジンからの書き換えは断る（CSRF対策）', async () => {
    const { t } = await setupStore()
    const res = await t.req('/api/staff/pause', { cookie: t.staffCookie, json: { paused: true }, origin: 'https://evil.example' })
    expect(res.status).toBe(403)
  })

  it('ログインの失敗が続くとロックされる', async () => {
    const { t } = await setupStore()
    for (let i = 0; i < 5; i++) await t.req('/api/auth/login', { json: { loginId: 'staff1', password: 'wrong-password' } })
    const res = await t.req('/api/auth/login', { json: { loginId: 'staff1', password: 'staff-password-123' } })
    expect(res.status).toBe(429)
  })
})
