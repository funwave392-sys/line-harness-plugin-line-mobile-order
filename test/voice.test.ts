import { describe, expect, it } from 'vitest'
import { VoiceParserError } from '../src/integrations/voice-order'
import { setupStore } from './helpers'

async function enable(t: Awaited<ReturnType<typeof setupStore>>['t']) {
  await t.call('/api/admin/config', { cookie: t.ownerCookie, method: 'PUT', json: { voiceOrderEnabled: true } })
}

describe('話して注文', () => {
  it('最初はオフ。オンにしても Claude API のキーがなければ出さない', async () => {
    const { t } = await setupStore()
    expect((await t.call('/api/liff/config')).voiceOrder).toBe(false)
    const bearer = await t.session(1)
    const off = await t.req('/api/voice/parse', { bearer, json: { kind: 'dine_in', text: '唐揚げ定食' } })
    expect(off.status).toBe(404)
    await enable(t)
    expect((await t.call('/api/liff/config')).voiceOrder).toBe(true)
    t.voiceKey.set = false
    expect((await t.call('/api/liff/config')).voiceOrder).toBe(false)
    expect((await t.call('/api/admin/config', { cookie: t.ownerCookie })).voiceReady).toBe(false)
  })

  it('LINEログインが必要', async () => {
    const { t } = await setupStore()
    await enable(t)
    const res = await t.req('/api/voice/parse', { json: { kind: 'dine_in', text: '唐揚げ定食' } })
    expect(res.status).toBe(401)
    expect(t.voice.calls).toHaveLength(0)
  })

  it('AI の答えはメニューと照らし合わせる（ないID・ない選択肢は捨てる、必須の未選択は本人に選んでもらう）', async () => {
    const { t, ids, choice } = await setupStore()
    await enable(t)
    const bearer = await t.session(1)
    t.voice.next = {
      lines: [
        { menuItemId: ids.karaage, quantity: 1, choiceIds: [choice(ids.karaage, '大盛り'), 'made-up-choice'] },
        { menuItemId: ids.karaage, quantity: 0, choiceIds: [] },
        { menuItemId: 'made-up-item', quantity: 3, choiceIds: [] },
        { menuItemId: ids.beer, quantity: 200, choiceIds: [] },
      ],
      unmatched: ['ハイボール'],
      allergyMentions: [],
    }
    const r = await t.call('/api/voice/parse', { bearer, json: { kind: 'dine_in', text: '唐揚げ定食ふたつ、ひとつは大盛り。生ビール、ハイボール' } })
    expect(r.lines).toEqual([
      { menuItemId: ids.karaage, quantity: 1, choiceIds: [choice(ids.karaage, '大盛り')], needsOptions: false },
      { menuItemId: ids.karaage, quantity: 1, choiceIds: [], needsOptions: true },
      { menuItemId: ids.beer, quantity: 20, choiceIds: [], needsOptions: false },
    ])
    expect(r.unmatched).toEqual(['ハイボール'])
    expect(r.allergyMentions).toEqual([])
    // 候補を返すだけで、注文はしない
    const orders = await t.db.prepare('SELECT COUNT(*) AS n FROM orders').first<{ n: number }>()
    expect(orders!.n).toBe(0)
  })

  it('テイクアウトでは店内だけの商品をAIに渡さない。売り切れは「いま注文できない」に回す', async () => {
    const { t, ids } = await setupStore()
    await enable(t)
    await t.call('/api/staff/sold-out', { cookie: t.staffCookie, json: { menuItemId: ids.lunch, soldOut: true } })
    const bearer = await t.session(1)
    t.voice.next = { lines: [{ menuItemId: ids.lunch, quantity: 1, choiceIds: [] }, { menuItemId: ids.beer, quantity: 1, choiceIds: [] }], unmatched: [], allergyMentions: [] }
    const r = await t.call('/api/voice/parse', { bearer, json: { kind: 'takeout', text: 'ランチ丼と生ビール' } })
    expect(t.voice.calls[0].menu.map(m => m.name)).not.toContain('生ビール')
    expect(t.voice.calls[0].menu.find(m => m.name === 'ランチ丼')!.soldOut).toBe(true)
    expect(r.lines).toEqual([])
    expect(r.unavailable).toEqual([{ name: 'ランチ丼', reason: '売り切れ' }])
  })

  it('アレルギーや「〜抜き」は、AIが見落としても言葉で拾って注意を出す', async () => {
    const { t, ids, choice } = await setupStore()
    await enable(t)
    const bearer = await t.session(1)
    t.voice.next = { lines: [{ menuItemId: ids.karaage, quantity: 1, choiceIds: [choice(ids.karaage, '普通')] }], unmatched: [], allergyMentions: [] }
    const r = await t.call('/api/voice/parse', { bearer, json: { kind: 'dine_in', text: '唐揚げ定食、ネギ抜きで' } })
    expect(r.allergyMentions).toEqual(['ネギ抜きで'])
    t.voice.next = { lines: [], unmatched: [], allergyMentions: ['卵アレルギーがあります'] }
    const r2 = await t.call('/api/voice/parse', { bearer, json: { kind: 'dine_in', text: '卵アレルギーがあります' } })
    expect(r2.allergyMentions).toEqual(['卵アレルギーがあります'])
  })

  it('使いすぎは止める（1人1時間15回まで）。AIの失敗は分かる言葉で返す', async () => {
    const { t } = await setupStore()
    await enable(t)
    const bearer = await t.session(1)
    for (let i = 0; i < 15; i++) await t.call('/api/voice/parse', { bearer, json: { kind: 'dine_in', text: 'ビール' } })
    const over = await t.req('/api/voice/parse', { bearer, json: { kind: 'dine_in', text: 'ビール' } })
    expect(over.status).toBe(429)
    expect(t.voice.calls).toHaveLength(15)
    // 1時間たてばまた使える
    t.clock.now = new Date(t.clock.now.getTime() + 3601_000)
    const bearer2 = await t.session(1) // お客さまセッションは1時間なので取り直す
    t.voice.next = new VoiceParserError('聞き取りに失敗しました。メニューから選んでください。')
    const failed = await t.req('/api/voice/parse', { bearer: bearer2, json: { kind: 'dine_in', text: 'ビール' } })
    expect(failed.status).toBe(502)
    expect(((await failed.json()) as any).error.message).toContain('メニューから選んでください')
  })

  it('長すぎる文は受け付けない', async () => {
    const { t } = await setupStore()
    await enable(t)
    const bearer = await t.session(1)
    const res = await t.req('/api/voice/parse', { bearer, json: { kind: 'dine_in', text: 'あ'.repeat(301) } })
    expect(res.status).toBe(400)
  })
})
