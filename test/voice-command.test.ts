import { describe, expect, it } from 'vitest'
import { VoiceCommandError } from '../src/integrations/voice-command'
import { setupStore, type TestCtx } from './helpers'

async function plan(t: TestCtx, text: string) {
  return t.call('/api/admin/voice/plan', {
    cookie: t.ownerCookie,
    json: { text },
  })
}

async function run(t: TestCtx, p: any) {
  const actions = p.actions.filter((a: any) => !a.noChange).map((a: any) => ({ op: a.op, args: a.args, summary: a.summary }))
  return t.req('/api/admin/voice/run', {
    cookie: t.ownerCookie,
    json: { actions, token: p.token },
  })
}

const soldOut = async (t: TestCtx, id: string) =>
  (await t.db.prepare('SELECT sold_out FROM menu_items WHERE id = ?').bind(id).first<{ sold_out: number }>())!.sold_out
const paused = async (t: TestCtx) => (await t.call('/api/admin/config', { cookie: t.ownerCookie })).config.orderingPaused as boolean

describe('管理画面の「声で指示」', () => {
  it('Claude API のキーがなければ使えない。スタッフは使えない', async () => {
    const { t } = await setupStore()
    expect((await t.call('/api/admin/config', { cookie: t.ownerCookie })).voiceCommandReady).toBe(true)
    const staff = await t.req('/api/admin/voice/plan', {
      cookie: t.staffCookie,
      json: { text: '受付止めて' },
    })
    expect(staff.status).toBe(403)
    t.voiceKey.set = false
    expect((await t.call('/api/admin/config', { cookie: t.ownerCookie })).voiceCommandReady).toBe(false)
    const off = await t.req('/api/admin/voice/plan', {
      cookie: t.ownerCookie,
      json: { text: '受付止めて' },
    })
    expect(off.status).toBe(404)
    expect(t.voiceCmd.calls).toHaveLength(0)
  })

  it('聞いた内容を確かめるだけで、［実行する］まで何も変えない。実行すると変わり、操作ログに残る', async () => {
    const { t, ids } = await setupStore()
    t.voiceCmd.next = {
      commands: [
        {
          type: 'set_sold_out',
          item: '唐揚げ',
          option_choice: null,
          sold_out: true,
        },
        {
          type: 'set_sold_out',
          item: '唐揚げ定食',
          option_choice: '大盛り',
          sold_out: true,
        },
        {
          type: 'set_sold_out',
          item: 'ハイボール',
          option_choice: null,
          sold_out: true,
        },
        { type: 'set_ordering_paused', paused: true },
        { type: 'show_overview' },
      ],
      unclear: ['返金して'],
    }
    const p = await plan(t, '唐揚げ売り切れ、大盛りも。ハイボールも。受付止めて。今日どう？返金して')
    expect(p.actions.map((a: any) => a.summary)).toEqual([
      '「唐揚げ定食」を売り切れにします',
      '「唐揚げ定食」の「大盛り」を売り切れにします',
      'LINEからの注文の受付を止めます（スタッフの入力はできます）',
    ])
    expect(p.problems.join('\n')).toContain('ハイボール')
    expect(p.problems.join('\n')).toContain('返金して')
    expect(p.overview.settings.orderingPaused).toBe(false)
    expect(typeof p.token).toBe('string')
    // AI にはメニューの名前と、いまの状態を渡す
    expect(t.voiceCmd.calls[0].store.menu.map(i => i.name)).toContain('唐揚げ定食')
    // まだ変わっていない
    expect(await soldOut(t, ids.karaage)).toBe(0)
    expect(await paused(t)).toBe(false)

    const res = await run(t, p)
    expect(res.status).toBe(200)
    expect(((await res.json()) as any).results.every((r: any) => r.ok)).toBe(true)
    expect(await soldOut(t, ids.karaage)).toBe(1)
    expect(await paused(t)).toBe(true)
    const logs = await t.db
      .prepare("SELECT action, staff_login_id FROM audit_logs WHERE action IN ('menu.sold_out', 'store.pause')")
      .all<{ action: string; staff_login_id: string }>()
    expect(logs.results).toHaveLength(3)
    expect(logs.results.every(l => l.staff_login_id === 'owner')).toBe(true)

    // 同じ確認コードは1回だけ
    const again = await run(t, p)
    expect(again.status).toBe(409)
  })

  it('内容を書き換えたり、5分過ぎたりすると実行しない', async () => {
    const { t, ids } = await setupStore()
    t.voiceCmd.next = {
      commands: [
        {
          type: 'set_sold_out',
          item: '生ビール',
          option_choice: null,
          sold_out: true,
        },
      ],
      unclear: [],
    }
    const p = await plan(t, '生ビール売り切れ')
    const tampered = {
      ...p,
      actions: [{ ...p.actions[0], args: { ...p.actions[0].args, item: ids.karaage } }],
    }
    expect((await run(t, tampered)).status).toBe(409)
    expect(
      (
        await t.req('/api/admin/voice/run', {
          cookie: t.ownerCookie,
          json: {
            actions: [{ op: 'refund_check', args: {}, summary: 'x' }],
            token: p.token,
          },
        })
      ).status,
    ).toBe(400)
    t.clock.now = new Date(t.clock.now.getTime() + 6 * 60_000)
    expect((await run(t, p)).status).toBe(409)
    expect(await soldOut(t, ids.beer)).toBe(0)
  })

  it('もうその状態なら「変わらない」と出し、実行する内容がなければ確認コードを出さない', async () => {
    const { t } = await setupStore()
    t.voiceCmd.next = {
      commands: [{ type: 'set_ordering_paused', paused: false }],
      unclear: [],
    }
    const p = await plan(t, '受付再開して')
    expect(p.actions[0].noChange).toBe(true)
    expect(p.token).toBeNull()
  })

  it('営業時間は、設定と同じきまりで確かめる', async () => {
    const { t } = await setupStore()
    t.voiceCmd.next = {
      commands: [
        {
          type: 'set_business_hours',
          open_time: '11:00',
          close_time: '22:00',
          last_order_time: '21:30',
          closed_weekdays: ['水'],
        },
        {
          type: 'set_business_hours',
          open_time: null,
          close_time: null,
          last_order_time: null,
          closed_weekdays: ['祝'],
        },
      ],
      unclear: [],
    }
    const p = await plan(t, '11時から22時、ラストオーダー21時半、水曜定休')
    expect(p.actions).toHaveLength(1)
    expect(p.actions[0].summary).toBe('営業時間を 11:00〜22:00、ラストオーダーを 21:30、定休日を 水曜日に変えます')
    expect(p.problems.join('')).toContain('祝')
    expect((await run(t, p)).status).toBe(200)
    const c = (await t.call('/api/admin/config', { cookie: t.ownerCookie })).config
    expect([c.openTime, c.closeTime, c.lastOrderTime, c.closedWeekdays]).toEqual(['11:00', '22:00', '21:30', [3]])
  })

  it('AI が失敗したら、画面から操作するよう伝える', async () => {
    const { t } = await setupStore()
    t.voiceCmd.next = new VoiceCommandError('聞き取りに失敗しました。もう一度話すか、画面から操作してください。')
    const res = await t.req('/api/admin/voice/plan', {
      cookie: t.ownerCookie,
      json: { text: '受付止めて' },
    })
    expect(res.status).toBe(502)
  })
})
