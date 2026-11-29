import { describe, expect, it } from 'vitest'
import { base64url } from '../src/lib/crypto'
import { joinTable, key, lineUserId, OWNER_PASSWORD, setupStore, STAFF_PASSWORD, type TestCtx } from './helpers'

const REDIRECT = 'https://claude.ai/api/mcp/auth_callback'

async function pkce() {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)))
  const challenge = base64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)))
  return { verifier, challenge }
}

function form(t: TestCtx, path: string, fields: Record<string, string>, origin: string | null = 'https://order.example.test') {
  return t.req(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
    origin,
  })
}

/** Claude と同じ手順で許可を取り、アクセストークンを得る */
async function connect(t: TestCtx, loginId = 'owner', password = OWNER_PASSWORD) {
  const reg = await t.call('/api/oauth/register', { json: { client_name: 'Claude', redirect_uris: [REDIRECT] }, origin: null })
  const { verifier, challenge } = await pkce()
  const params = { client_id: reg.client_id, redirect_uri: REDIRECT, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', state: 'st-1' }
  const page = await t.req(`/api/oauth/authorize?${new URLSearchParams(params)}`, { origin: null })
  expect(page.status).toBe(200)
  const res = await form(t, '/api/oauth/authorize', { ...params, loginId, password })
  if (res.status !== 302) return { res, clientId: reg.client_id as string }
  const loc = new URL(res.headers.get('Location')!)
  expect(loc.searchParams.get('state')).toBe('st-1')
  const tok = await form(t, '/api/oauth/token', { grant_type: 'authorization_code', code: loc.searchParams.get('code')!, code_verifier: verifier, client_id: reg.client_id, redirect_uri: REDIRECT }, null)
  return { res, clientId: reg.client_id as string, code: loc.searchParams.get('code')!, verifier, token: (await tok.json()) as any }
}

let rpcId = 0
async function rpc(t: TestCtx, accessToken: string | null, method: string, params: Record<string, unknown> = {}) {
  const res = await t.req('/mcp', { json: { jsonrpc: '2.0', id: ++rpcId, method, params }, bearer: accessToken ?? undefined, origin: null })
  return { status: res.status, body: (await res.json()) as any, headers: res.headers }
}

async function tool(t: TestCtx, token: string, name: string, args: Record<string, unknown> = {}) {
  const r = await rpc(t, token, 'tools/call', { name, arguments: args })
  return r.body.result as { isError: boolean; structuredContent?: any; content: { text: string }[] }
}

describe('Claude 連携（MCP）', () => {
  it('許可なしでは 401 と、許可の手順のありかを返す', async () => {
    const { t } = await setupStore()
    const r = await rpc(t, null, 'tools/list')
    expect(r.status).toBe(401)
    expect(r.headers.get('WWW-Authenticate')).toContain('/.well-known/oauth-protected-resource/mcp')
    const meta = await t.call('/.well-known/oauth-authorization-server', { origin: null })
    expect(meta.code_challenge_methods_supported).toEqual(['S256'])
    expect(meta.authorization_endpoint).toBe('https://order.example.test/api/oauth/authorize')
  })

  it('オーナーのIDとパスワードで許可 → トークン → 初期化・ツール一覧', async () => {
    const { t } = await setupStore()
    const { token } = await connect(t)
    expect(token.token_type).toBe('Bearer')
    const init = await rpc(t, token.access_token, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
    expect(init.body.result.protocolVersion).toBe('2025-06-18')
    expect(init.body.result.serverInfo.name).toBe('zerdy')
    const list = await rpc(t, token.access_token, 'tools/list')
    const names = list.body.result.tools.map((x: any) => x.name)
    expect(names).toEqual(expect.arrayContaining(['set_sold_out', 'add_menu_item', 'get_sales', 'set_business_hours', 'set_ordering_paused', 'set_notification', 'refund_check']))
    expect(list.body.result.tools.find((x: any) => x.name === 'refund_check').annotations.destructiveHint).toBe(true)
  })

  it('スタッフ・まちがったパスワードでは許可できない。コードは1回だけ・PKCEが合わないと使えない', async () => {
    const { t } = await setupStore()
    const staff = await connect(t, 'staff1', STAFF_PASSWORD)
    expect(staff.res.status).toBe(403)
    const wrong = await connect(t, 'owner', 'wrong-password-xx')
    expect(wrong.res.status).toBe(401)
    const ok = await connect(t)
    const again = await form(t, '/api/oauth/token', { grant_type: 'authorization_code', code: ok.code!, code_verifier: ok.verifier!, client_id: ok.clientId }, null)
    expect(again.status).toBe(400)
    // 別のサイトからの許可の送信は断る
    const csrf = await form(t, '/api/oauth/authorize', { client_id: ok.clientId }, 'https://evil.example')
    expect(csrf.status).toBe(403)
  })

  it('更新トークンで入れ替え。管理画面で止めると使えなくなる', async () => {
    const { t } = await setupStore()
    const { token, clientId } = await connect(t)
    const r = await form(t, '/api/oauth/token', { grant_type: 'refresh_token', refresh_token: token.refresh_token, client_id: clientId }, null)
    const next = (await r.json()) as any
    expect(next.access_token).not.toBe(token.access_token)
    expect((await rpc(t, token.access_token, 'tools/list')).status).toBe(401) // 古いものは使えない
    expect((await rpc(t, next.access_token, 'tools/list')).status).toBe(200)
    const list = await t.call('/api/admin/claude', { cookie: t.ownerCookie })
    expect(list.mcpUrl).toBe('https://order.example.test/mcp')
    expect(list.connections).toHaveLength(1)
    await t.call(`/api/admin/claude/${list.connections[0].id}/revoke`, { cookie: t.ownerCookie, json: {} })
    expect((await rpc(t, next.access_token, 'tools/list')).status).toBe(401)
    // スタッフは連携の一覧を見られない
    expect((await t.req('/api/admin/claude', { cookie: t.staffCookie })).status).toBe(403)
  })

  it('売り切れ・商品の追加と変更・販売をやめる（操作ログに Claude と残る）', async () => {
    const { t } = await setupStore()
    const { token } = await connect(t)
    const a = token.access_token
    expect((await tool(t, a, 'set_sold_out', { item: '唐揚げ', sold_out: true })).structuredContent).toEqual({ item: '唐揚げ定食', soldOut: true })
    expect((await tool(t, a, 'set_sold_out', { item: '唐揚げ定食', option_choice: '大盛り', sold_out: true })).structuredContent.choice).toBe('大盛り')
    const unknown = await tool(t, a, 'set_sold_out', { item: 'カレー', sold_out: true })
    expect(unknown.isError).toBe(true)
    expect(unknown.content[0].text).toContain('見つかりません')

    const add = await tool(t, a, 'add_menu_item', {
      category: 'お食事',
      name: '親子丼',
      price_yen: 880,
      options: [{ name: 'ごはん', required: true, choices: [{ name: '普通' }, { name: '大盛り', price_yen: 100 }] }],
    })
    expect(add.isError).toBe(false)
    const noCat = await tool(t, a, 'add_menu_item', { category: 'デザート', name: 'プリン', price_yen: 300 })
    expect(noCat.content[0].text).toContain('add_category')
    await tool(t, a, 'add_category', { name: 'デザート' })
    expect((await tool(t, a, 'add_menu_item', { category: 'デザート', name: 'プリン', price_yen: 300 })).isError).toBe(false)

    const upd = await tool(t, a, 'update_menu_item', { item: '親子丼', price_yen: 920, recommended: true })
    expect(upd.structuredContent.now.priceYen).toBe(920)
    expect(upd.structuredContent.now.options[0].choices).toHaveLength(2) // オプションはそのまま
    await tool(t, a, 'stop_selling_menu_item', { item: 'プリン' })
    const menu = await t.call('/api/menu?kind=dine_in')
    const names = menu.categories.flatMap((c: any) => c.items.map((i: any) => i.name))
    expect(names).toContain('親子丼')
    expect(names).not.toContain('プリン')
    const audit = await t.call('/api/admin/audit', { cookie: t.ownerCookie })
    expect(audit.items.some((x: any) => x.loginId === 'owner (Claude)' && x.action === 'menu_item.update')).toBe(true)
  })

  it('営業時間・定休日・受付停止・LINE通知', async () => {
    const { t } = await setupStore()
    const a = (await connect(t)).token.access_token
    const h = await tool(t, a, 'set_business_hours', { open_time: '11:00', close_time: '22:00', last_order_time: '21:30', closed_weekdays: ['水'] })
    expect(h.structuredContent).toMatchObject({ hours: '11:00〜22:00', lastOrder: '21:30', closedWeekdays: ['水'] })
    expect((await tool(t, a, 'set_business_hours', { closed_weekdays: ['祝'] })).isError).toBe(true)
    await tool(t, a, 'set_ordering_paused', { paused: true })
    expect((await t.call('/api/liff/config')).store.orderingPaused).toBe(true)
    const n = await tool(t, a, 'set_notification', { kind: 'dine_in_accepted', enabled: true, text: '{storeName}です。ご注文ありがとうございます。' })
    expect(n.structuredContent).toMatchObject({ enabled: true, text: '{storeName}です。ご注文ありがとうございます。' })
    const s = await tool(t, a, 'get_store_settings')
    expect(s.structuredContent.notifications.dine_in_accepted.enabled).toBe(true)
  })

  it('売上の確認', async () => {
    const { t, ids } = await setupStore()
    const s = await joinTable(t, 1, ids.table1)
    const o = await t.call('/api/table/orders', { ...s, key: key(), json: { lines: [{ menuItemId: ids.beer, quantity: 2 }] } })
    await t.call(`/api/staff/checks/${o.checkId}/pay`, { cookie: t.staffCookie, json: { expectedSubtotalYen: 1200, paymentMethod: 'cash' } })
    const a = (await connect(t)).token.access_token
    const sales = await tool(t, a, 'get_sales')
    expect(sales.structuredContent.totalYen).toBe(1200)
    expect(sales.structuredContent.items[0]).toMatchObject({ name: '生ビール', quantity: 2 })
    const ov = await tool(t, a, 'get_overview')
    expect(ov.structuredContent.todaySalesYen).toBe(1200)
  })

  it('返金は、確認コードなしでは実行しない。了承後に同じ内容で呼ぶと実行し、ポイントも取り消す', async () => {
    const { t, ids } = await setupStore()
    const s = await joinTable(t, 1, ids.table1)
    const o = await t.call('/api/table/orders', { ...s, key: key(), json: { lines: [{ menuItemId: ids.beer, quantity: 2 }] } })
    const paid = await t.call(`/api/staff/checks/${o.checkId}/pay`, { cookie: t.staffCookie, json: { expectedSubtotalYen: 1200, paymentMethod: 'cash' } })
    expect(paid.status).toBe('paid')
    expect(t.memberCard.balances.get(lineUserId(1))).toBe(12)
    const a = (await connect(t)).token.access_token

    const first = await tool(t, a, 'refund_check', { check_no: o.checkNo, reason: 'お客さまの都合' })
    expect(first.structuredContent.status).toBe('needs_confirmation')
    expect(first.structuredContent.summary).toContain('返金')
    let detail = await t.call(`/api/admin/checks/${o.checkId}`, { cookie: t.ownerCookie })
    expect(detail.check.status).toBe('paid') // まだ何もしていない

    const confirm = first.structuredContent.confirm_token
    // 中身を変えた呼び出しには使えない
    expect((await tool(t, a, 'refund_check', { check_no: o.checkNo, reason: '別の理由', confirm_token: confirm })).isError).toBe(true)
    const done = await tool(t, a, 'refund_check', { check_no: o.checkNo, reason: 'お客さまの都合', confirm_token: confirm })
    expect(done.structuredContent.status).toBe('done')
    detail = await t.call(`/api/admin/checks/${o.checkId}`, { cookie: t.ownerCookie })
    expect(detail.check.status).toBe('refunded')
    expect(t.memberCard.balances.get(lineUserId(1))).toBe(0)

    // 期限切れの確認コード
    const s2 = await joinTable(t, 2, ids.table2)
    const o2 = await t.call('/api/table/orders', { ...s2, key: key(), json: { lines: [{ menuItemId: ids.beer, quantity: 1 }] } })
    const c1 = await tool(t, a, 'cancel_check', { check_no: o2.checkNo, reason: 'テスト' })
    t.clock.now = new Date(t.clock.now.getTime() + 6 * 60_000)
    const a2 = (await connect(t)).token.access_token
    const late = await tool(t, a2, 'cancel_check', { check_no: o2.checkNo, reason: 'テスト', confirm_token: c1.structuredContent.confirm_token })
    expect(late.isError).toBe(true)
    expect(late.content[0].text).toContain('期限')
  })

  it('注文の取り消しも確認してから。会計済みの伝票の注文は取り消せない', async () => {
    const { t, ids } = await setupStore()
    const s = await joinTable(t, 1, ids.table1)
    const o = await t.call('/api/table/orders', { ...s, key: key(), json: { lines: [{ menuItemId: ids.beer, quantity: 1 }] } })
    await t.call('/api/table/orders', { ...s, key: key(), json: { lines: [{ menuItemId: ids.beer, quantity: 2 }] } })
    const a = (await connect(t)).token.access_token
    const first = await tool(t, a, 'cancel_order', { order_no: o.orderNo, reason: '入力ミス' })
    const done = await tool(t, a, 'cancel_order', { order_no: o.orderNo, reason: '入力ミス', confirm_token: first.structuredContent.confirm_token })
    expect(done.structuredContent.status).toBe('done')
    const view = await t.call('/api/table/check', s)
    expect(view.check.totalYen).toBe(1200)
  })
})
