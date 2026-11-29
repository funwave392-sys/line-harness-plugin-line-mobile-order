import { describe, expect, it } from 'vitest'
import { createMemberCardPort, signRequest } from '../src/integrations/member-card'
import { joinTable, key, lineUserId, outbox, setupStore } from './helpers'

async function twoPeopleCheck() {
  const ctx = await setupStore()
  const { t, ids } = ctx
  const a = await joinTable(t, 1, ids.table1)
  const b = await joinTable(t, 2, ids.table1)
  const o = await t.call('/api/table/orders', { ...a, key: key(), json: { lines: [{ menuItemId: ids.beer, quantity: 2 }] } }) // 1200
  await t.call('/api/table/orders', { ...b, key: key(), json: { lines: [{ menuItemId: ids.beer, quantity: 1 }] } }) // 600
  await t.call('/api/staff/orders', {
    cookie: t.staffCookie,
    key: key(),
    json: { kind: 'dine_in', tableId: ids.table1, lines: [{ menuItemId: ids.beer, quantity: 1 }] },
  }) // 600（スタッフ入力 → 最初に参加した人へ）
  return { ...ctx, checkId: o.checkId as string }
}

describe('会員カードとのポイント連携', () => {
  it('会計すると、注文した人それぞれにその人の注文分のポイントが付く（スタッフ入力分は最初の人へ）', async () => {
    const { t, checkId } = await twoPeopleCheck()
    const paid = await t.call(`/api/staff/checks/${checkId}/pay`, { cookie: t.staffCookie, json: { expectedSubtotalYen: 2400, paymentMethod: 'cash' } })
    expect(paid.points.map((p: any) => p.amountYen).sort((a: number, b: number) => a - b)).toEqual([600, 1800])
    expect(t.memberCard.balances.get(lineUserId(1))).toBe(18)
    expect(t.memberCard.balances.get(lineUserId(2))).toBe(6)
    const rows = await outbox(t)
    expect(rows.every(r => r.status === 'sent')).toBe(true)
    const req = [...t.memberCard.earns.values()][0].req
    expect(req).toMatchObject({ storeId: 'store-main', source: 'mobile_order', externalRef: checkId, displayName: 'お客さま1' })
    expect(rows[0].idempotency_key).toMatch(new RegExp(`^mo-earn-${checkId}-[0-9a-f]{16}$`))
  })

  it('値引きは按分する。相手を1人に決めると全額がその人に付く', async () => {
    const { t, checkId } = await twoPeopleCheck()
    await t.call(`/api/staff/checks/${checkId}/pay`, {
      cookie: t.staffCookie,
      json: { expectedSubtotalYen: 2400, discountYen: 400, pointsRecipient: 2, paymentMethod: 'cash' },
    })
    expect(t.memberCard.balances.get(lineUserId(2))).toBe(20)
    expect(t.memberCard.balances.has(lineUserId(1))).toBe(false)

    const second = await twoPeopleCheck()
    await second.t.call(`/api/staff/checks/${second.checkId}/pay`, {
      cookie: second.t.staffCookie,
      json: { expectedSubtotalYen: 2400, discountYen: 400, paymentMethod: 'cash' },
    })
    const amounts = [...second.t.memberCard.earns.values()].map(e => e.req.amountYen).sort((a, b) => a - b)
    expect(amounts).toEqual([500, 1500])
  })

  it('「付けない」を選ぶとポイントは送らない。スタッフ入力だけの伝票も送らない', async () => {
    const { t, checkId, ids } = await twoPeopleCheck()
    await t.call(`/api/staff/checks/${checkId}/pay`, { cookie: t.staffCookie, json: { expectedSubtotalYen: 2400, paymentMethod: 'cash', pointsRecipient: 'none' } })
    const o = await t.call('/api/staff/orders', {
      cookie: t.staffCookie,
      key: key(),
      json: { kind: 'dine_in', tableId: ids.table2, lines: [{ menuItemId: ids.beer, quantity: 1 }] },
    })
    await t.call(`/api/staff/checks/${o.checkId}/pay`, { cookie: t.staffCookie, json: { expectedSubtotalYen: 600, paymentMethod: 'cash' } })
    expect(await outbox(t)).toHaveLength(0)
  })

  it('会員カードが一時的に失敗したら再送し、二重には付かない', async () => {
    const { t, checkId } = await twoPeopleCheck()
    t.memberCard.failNext = { status: 503, code: 'internal_error' }
    await t.call(`/api/staff/checks/${checkId}/pay`, { cookie: t.staffCookie, json: { expectedSubtotalYen: 2400, paymentMethod: 'cash' } })
    let rows = await outbox(t)
    expect(rows.map(r => r.status).sort()).toEqual(['pending', 'sent'])
    const { runScheduled } = await import('../src/jobs/scheduled')
    t.clock.now = new Date(t.clock.now.getTime() + 5 * 60_000)
    await runScheduled('*/5 * * * *', t.env, { harness: () => t.harness, memberCard: () => t.memberCard }, t.clock.now)
    await runScheduled('*/5 * * * *', t.env, { harness: () => t.harness, memberCard: () => t.memberCard }, t.clock.now)
    rows = await outbox(t)
    expect(rows.every(r => r.status === 'sent')).toBe(true)
    expect(t.memberCard.balances.get(lineUserId(1))).toBe(18)
    expect(t.memberCard.balances.get(lineUserId(2))).toBe(6)
  })

  it('定期処理がなくても、スタッフ画面の読み直しのついでに再送する（1分に1回まで）', async () => {
    const { resetSweepForTest } = await import('../src/routes/staff')
    const { t, checkId } = await twoPeopleCheck()
    t.memberCard.failNext = { status: 503, code: 'internal_error' }
    await t.call(`/api/staff/checks/${checkId}/pay`, { cookie: t.staffCookie, json: { expectedSubtotalYen: 2400, paymentMethod: 'cash' } })
    expect((await outbox(t)).map(r => r.status).sort()).toEqual(['pending', 'sent'])
    resetSweepForTest()
    t.clock.now = new Date(t.clock.now.getTime() + 2 * 60_000)
    await t.call('/api/staff/board', { cookie: t.staffCookie })
    expect((await outbox(t)).every(r => r.status === 'sent')).toBe(true)
    expect(t.memberCard.balances.get(lineUserId(1))).toBe(18)
  })

  it('返金するとポイントを取り消す。もう使われていたら失敗として管理画面に出す', async () => {
    const { t, checkId } = await twoPeopleCheck()
    await t.call(`/api/staff/checks/${checkId}/pay`, { cookie: t.staffCookie, json: { expectedSubtotalYen: 2400, paymentMethod: 'cash' } })
    // スタッフは返金できない
    expect((await t.req(`/api/admin/checks/${checkId}/refund`, { cookie: t.staffCookie, json: { reason: '返品' } })).status).toBe(403)
    t.memberCard.balances.set(lineUserId(2), 0) // お客さま2はポイントを使った
    await t.call(`/api/admin/checks/${checkId}/refund`, { cookie: t.ownerCookie, json: { reason: '料理の不備' } })
    expect(t.memberCard.balances.get(lineUserId(1))).toBe(0)
    const failed = await t.call('/api/admin/outbox?status=failed', { cookie: t.ownerCookie })
    expect(failed.items).toHaveLength(1)
    expect(failed.items[0].kind).toBe('points_reverse')
    expect(failed.items[0].lastError).toContain('手動調整')
    // 2回返金しても取り消しは増えない
    await t.call(`/api/admin/checks/${checkId}/refund`, { cookie: t.ownerCookie, json: { reason: '料理の不備' } })
    expect((await outbox(t)).filter(r => r.kind === 'points_reverse')).toHaveLength(2)
    const detail = await t.call(`/api/admin/checks/${checkId}`, { cookie: t.ownerCookie })
    expect(detail.check.status).toBe('refunded')
  })

  it('送る前に返金したポイントは送らない', async () => {
    const { t, checkId } = await twoPeopleCheck()
    t.memberCard.failNext = { status: 400, code: 'invalid_storeId' } // 1件目は送れずに failed
    await t.call(`/api/staff/checks/${checkId}/pay`, { cookie: t.staffCookie, json: { expectedSubtotalYen: 2400, paymentMethod: 'cash' } })
    await t.call(`/api/admin/checks/${checkId}/refund`, { cookie: t.ownerCookie, json: { reason: '取り消し' } })
    const rows = await outbox(t)
    expect(rows.filter(r => r.kind === 'points_earn').map(r => r.status).sort()).toEqual(['sent', 'skipped'])
    expect(rows.filter(r => r.kind === 'points_reverse')).toHaveLength(1)
  })

  it('会員カードの接続設定がなければポイントは積まない（会計はできる）', async () => {
    const { t, ids } = await setupStore('both', { MEMBER_CARD_API_URL: '' })
    const s = await joinTable(t, 1, ids.table1)
    const o = await t.call('/api/table/orders', { ...s, key: key(), json: { lines: [{ menuItemId: ids.beer, quantity: 1 }] } })
    await t.call(`/api/staff/checks/${o.checkId}/pay`, { cookie: t.staffCookie, json: { expectedSubtotalYen: 600, paymentMethod: 'cash' } })
    expect(await outbox(t)).toHaveLength(0)
    const ctx = await t.call('/api/staff/context', { cookie: t.staffCookie })
    expect(ctx.pointsAvailable).toBe(false)
  })

  it('署名は会員カード側のテスト用の値と一致する', async () => {
    const body = '{"lineUserId":"U00000000000000000000000000000001","storeId":"store-main","amountYen":3200,"source":"mobile_order","externalRef":"order-1"}'
    expect(await signRequest('test-secret-00000000000000000000', 1795000000, 'POST', '/api/integrations/points/earn', body)).toBe(
      'v1=hyANs0Fn9hMCBEOWHNmSjnYOSgv5PQYiztVNtl4_7XE',
    )
  })

  it('HTTPで呼ぶときのヘッダーと、エラーの再送の判定', async () => {
    const sent: { url: string; headers: Headers; body: string }[] = []
    let reply: Response = new Response(JSON.stringify({ operationId: 'op', replayed: false, memberCreated: true, amountYen: 3200, earnedPoints: 32, balanceAfter: 32 }))
    const fetchImpl = (async (url: string, init: RequestInit) => {
      sent.push({ url, headers: new Headers(init.headers), body: String(init.body) })
      return reply
    }) as unknown as typeof fetch
    const env = {
      MEMBER_CARD_API_URL: 'https://card.example.test/',
      MEMBER_CARD_STORE_ID: 'store-main',
      MEMBER_CARD_API_SECRET: 'x'.repeat(40),
    } as any
    const port = createMemberCardPort(env, fetchImpl, () => new Date(1795000000 * 1000))!
    const r = await port.earn({ lineUserId: lineUserId(1), storeId: 'store-main', amountYen: 3200, source: 'mobile_order', externalRef: 'c1' }, 'mo-earn-c1-x')
    expect(r.earnedPoints).toBe(32)
    expect(sent[0].url).toBe('https://card.example.test/api/integrations/points/earn')
    expect(sent[0].headers.get('Idempotency-Key')).toBe('mo-earn-c1-x')
    expect(sent[0].headers.get('X-LMC-Timestamp')).toBe('1795000000')
    expect(sent[0].headers.get('X-LMC-Signature')).toBe(
      await signRequest('x'.repeat(40), 1795000000, 'POST', '/api/integrations/points/earn', sent[0].body),
    )
    reply = new Response(JSON.stringify({ error: { code: 'member_busy', message: 'busy' } }), { status: 409 })
    await expect(port.earn({ lineUserId: lineUserId(1), storeId: 's', amountYen: 1, source: 'mobile_order', externalRef: 'c' }, 'k-1234567')).rejects.toMatchObject({
      retryable: true,
    })
    reply = new Response(JSON.stringify({ error: { code: 'unauthorized' } }), { status: 401 })
    await expect(port.earn({ lineUserId: lineUserId(1), storeId: 's', amountYen: 1, source: 'mobile_order', externalRef: 'c' }, 'k-1234567')).rejects.toMatchObject({
      retryable: false,
    })
    expect(createMemberCardPort({ ...env, MEMBER_CARD_API_SECRET: 'short' })).toBeNull()
  })
})
