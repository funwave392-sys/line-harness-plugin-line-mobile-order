import { describe, expect, it } from 'vitest'
import { key, lineUserId, outbox, setupStore } from './helpers'

describe('テイクアウト', () => {
  it('受け取り時間の候補は、準備時間のあと・閉店まで・刻みどおり', async () => {
    const { t } = await setupStore()
    const r = await t.call('/api/takeout/slots')
    expect(r.available).toBe(true)
    // 12:00 + 20分 → 12:30 から（11:00 起点の15分刻みで切り上げ）
    expect(r.slots[0].label).toBe('12:30')
    expect(r.slots.at(-1).label).toBe('21:00')
    expect(r.slots[0].remaining).toBe(5)
  })

  it('注文 → できあがりでLINE通知（L Harness経由）。受け渡しで画面から消える', async () => {
    const { t, ids, choice } = await setupStore()
    t.harness.addFriend(lineUserId(1))
    const bearer = await t.session(1)
    const slots = (await t.call('/api/takeout/slots')).slots
    const o = await t.call('/api/takeout/orders', {
      bearer,
      key: key(),
      json: { pickupAt: slots[0].at, lines: [{ menuItemId: ids.karaage, quantity: 1, choiceIds: [choice(ids.karaage, '大盛り')] }] },
    })
    expect(o.subtotalYen).toBe(1080)
    expect(o.pickupAt).toBe(slots[0].at)
    const status = (s: string) => t.call(`/api/staff/orders/${o.orderId}/status`, { cookie: t.staffCookie, json: { status: s } })
    await status('accepted')
    expect(t.harness.messages).toHaveLength(0) // テイクアウトの受付通知は既定でオフ
    await status('ready')
    expect(t.harness.messages).toHaveLength(1)
    expect(t.harness.messages[0].text).toContain(`注文番号：${o.orderNo}`)
    expect(t.harness.messages[0].key).toBe(`mo-msg-${o.orderId}-ready`)
    await t.call(`/api/staff/checks/${o.checkId}/pay`, { cookie: t.staffCookie, json: { expectedSubtotalYen: 1080, paymentMethod: 'cash' } })
    expect((await t.call('/api/staff/board', { cookie: t.staffCookie })).checks).toHaveLength(1)
    await status('served')
    expect((await t.call('/api/staff/board', { cookie: t.staffCookie })).checks).toHaveLength(0)
    const mine = await t.call('/api/me/orders', { bearer })
    expect(mine.checks[0].orders[0].status).toBe('served')
  })

  it('店内だけの商品はテイクアウトで頼めない。上限に達した時間は選べない', async () => {
    const { t, ids } = await setupStore()
    await t.call('/api/admin/config', { cookie: t.ownerCookie, method: 'PUT', json: { takeout: { maxOrdersPerSlot: 1 } } })
    const bearer = await t.session(1)
    const slot = (await t.call('/api/takeout/slots')).slots[0].at
    const beer = await t.req('/api/takeout/orders', { bearer, key: key(), json: { pickupAt: slot, lines: [{ menuItemId: ids.beer, quantity: 1 }] } })
    expect(((await beer.json()) as any).error.code).toBe('item_unavailable')
    const menu = await t.call('/api/menu?kind=takeout')
    expect(menu.categories.flatMap((c: any) => c.items).some((i: any) => i.name === '生ビール')).toBe(false)
    await t.call('/api/takeout/orders', { bearer, key: key(), json: { pickupAt: slot, lines: [{ menuItemId: ids.lunch, quantity: 1 }] } })
    const full = await t.req('/api/takeout/orders', { bearer, key: key(), json: { pickupAt: slot, lines: [{ menuItemId: ids.lunch, quantity: 1 }] } })
    expect(((await full.json()) as any).error.code).toBe('pickup_full')
    expect((await t.call('/api/takeout/slots')).slots[0].remaining).toBe(0)
    // 電話注文（スタッフ）は上限を超えて入れられる。名前は必須
    const noName = await t.req('/api/staff/orders', {
      cookie: t.staffCookie,
      key: key(),
      json: { kind: 'takeout', pickupAt: slot, lines: [{ menuItemId: ids.lunch, quantity: 1 }] },
    })
    expect(noName.status).toBe(400)
    const phone = await t.req('/api/staff/orders', {
      cookie: t.staffCookie,
      key: key(),
      json: { kind: 'takeout', pickupAt: slot, customerName: '山田', customerPhone: '090-0000-0000', lines: [{ menuItemId: ids.lunch, quantity: 1 }] },
    })
    expect(phone.status).toBe(200)
  })

  it('受け取り時間に販売時間外の商品は頼めない（ランチ丼を 15:00 受け取り）', async () => {
    const { t, ids } = await setupStore()
    const bearer = await t.session(1)
    const slot = (await t.call('/api/takeout/slots')).slots.find((s: any) => s.label === '15:00').at
    const res = await t.req('/api/takeout/orders', { bearer, key: key(), json: { pickupAt: slot, lines: [{ menuItemId: ids.lunch, quantity: 1 }] } })
    expect(((await res.json()) as any).error.code).toBe('outside_item_hours')
  })

  it('店内のみのお店ではテイクアウトできない。定休日・閉店後も受け付けない', async () => {
    const dine = await setupStore('dine_in')
    expect((await dine.t.call('/api/takeout/slots')).available).toBe(false)
    const { t } = await setupStore()
    await t.call('/api/admin/config', { cookie: t.ownerCookie, method: 'PUT', json: { closedWeekdays: [1] } })
    expect((await t.call('/api/takeout/slots')).reason).toContain('定休日')
    await t.call('/api/admin/config', { cookie: t.ownerCookie, method: 'PUT', json: { closedWeekdays: [] } })
    t.clock.now = new Date('2026-11-16T12:00:00.000Z') // 21:00
    expect((await t.call('/api/takeout/slots')).available).toBe(false)
  })

  it('友だちにいないお客さまへの通知は送らずに skipped。確認モードでは送らずに内容だけ記録', async () => {
    const { t, ids } = await setupStore('both', { DRY_RUN: 'true' })
    t.harness.addFriend(lineUserId(2))
    for (const user of [1, 2]) {
      const bearer = await t.session(user)
      const slot = (await t.call('/api/takeout/slots')).slots[0].at
      const o = await t.call('/api/takeout/orders', { bearer, key: key(), json: { pickupAt: slot, lines: [{ menuItemId: ids.lunch, quantity: 1 }] } })
      await t.call(`/api/staff/orders/${o.orderId}/status`, { cookie: t.staffCookie, json: { status: 'ready' } })
    }
    const rows = await outbox(t)
    expect(rows.map(r => r.status)).toEqual(['skipped', 'dry_run'])
    expect(rows[1].result.message.text).toContain('できあがりました')
    expect(t.harness.messages).toHaveLength(0)
  })

  it('L Harness が一時的に失敗しても、あとで同じ冪等キーで再送する', async () => {
    const { t, ids } = await setupStore()
    t.harness.addFriend(lineUserId(1))
    t.harness.failNextSend = 1
    const bearer = await t.session(1)
    const slot = (await t.call('/api/takeout/slots')).slots[0].at
    const o = await t.call('/api/takeout/orders', { bearer, key: key(), json: { pickupAt: slot, lines: [{ menuItemId: ids.lunch, quantity: 1 }] } })
    await t.call(`/api/staff/orders/${o.orderId}/status`, { cookie: t.staffCookie, json: { status: 'ready' } })
    let rows = await outbox(t)
    expect(rows[0].status).toBe('pending')
    expect(rows[0].attempts).toBe(1)
    const { runScheduled } = await import('../src/jobs/scheduled')
    t.clock.now = new Date(t.clock.now.getTime() + 2 * 60_000)
    await runScheduled('*/5 * * * *', t.env, { harness: () => t.harness, memberCard: () => t.memberCard }, t.clock.now)
    rows = await outbox(t)
    expect(rows[0].status).toBe('sent')
    expect(t.harness.messages).toHaveLength(1)
  })
})
