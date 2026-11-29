/**
 * 管理画面の「声で指示」: オーナーが話した（打った）文を、お店の操作（売り切れ・受付停止・営業時間・様子を見る）に置き換える。
 * AI は「やりたいこと」を出すだけ。名前の照合・確認・実行はサーバーで行い、変更はオーナーが［実行する］を押したときだけ。
 * 返金・取り消しのようなお金が動く操作は、ここでは扱わない（画面のボタンで行う）。
 */
import Anthropic from '@anthropic-ai/sdk'
import type { AppEnv } from '../env'
import { VOICE_MODEL } from './voice-order'

export interface VoiceCommandMenuItem {
  name: string
  soldOut: boolean
  choices: { name: string; soldOut: boolean }[]
}

export interface VoiceCommandStore {
  menu: VoiceCommandMenuItem[]
  orderingPaused: boolean
  openTime: string
  closeTime: string
  lastOrderTime: string | null
  closedWeekdays: string[]
}

export type RawCommand =
  | {
      type: 'set_sold_out'
      item: string
      option_choice: string | null
      sold_out: boolean
    }
  | { type: 'set_ordering_paused'; paused: boolean }
  | {
      type: 'set_business_hours'
      open_time: string | null
      close_time: string | null
      last_order_time: string | null
      closed_weekdays: string[] | null
    }
  | { type: 'show_overview' }

export interface VoiceCommandResult {
  commands: RawCommand[]
  /** 操作にできなかった言葉や、聞き返したいこと */
  unclear: string[]
}

export interface VoiceCommandPort {
  interpret(text: string, store: VoiceCommandStore): Promise<VoiceCommandResult>
}

export class VoiceCommandError extends Error {}

const SYSTEM = [
  'あなたは飲食店の管理画面の操作係です。お店のオーナーの言葉を、決められた操作（commands）に置き換えます。',
  '使える操作：',
  '- set_sold_out：商品を売り切れにする（sold_out: true）／販売中に戻す（false）。オプションの選択肢だけなら option_choice に選択肢の名前、商品全体なら null。',
  '- set_ordering_paused：LINEからの注文の受付を止める（paused: true。「受付終了」「受付止めて」「今日はもう終わり」）／再開する（false）。',
  '- set_business_hours：営業時間（open_time・close_time）、ラストオーダー（last_order_time。空文字で「閉店まで」）、定休日（closed_weekdays。例 ["水"]、空の配列で定休日なし）。変えない項目は null。時刻は HH:MM（24時間）。',
  '- show_overview：今日の売上・伝票・受付の状態を見せる（「今日どう？」「売上は？」「いま受付してる？」）。',
  'きまり：',
  '- item と option_choice には、渡されたメニューにある名前をそのまま書きます。言い方が少し違っても、どれか1つに決まるなら、その名前にします。決めきれないときは操作にせず、unclear に入れます。',
  '- 1つの言葉に複数の指示があれば、操作を複数並べます（例：「唐揚げとポテト売り切れ」→ 2つ）。',
  '- 上の操作にない指示（返金、取り消し、値段の変更、メニューの追加、スタッフ、お客さまの情報など）は操作にせず、unclear にその言葉のまま入れます。',
  '- 数字の売上などは、あなたが答えないでください。show_overview を使います。',
].join('\n')

const NULLABLE_STR = { anyOf: [{ type: 'string' }, { type: 'null' }] }

const SCHEMA = {
  type: 'object',
  properties: {
    commands: {
      type: 'array',
      items: {
        anyOf: [
          {
            type: 'object',
            properties: {
              type: { const: 'set_sold_out' },
              item: { type: 'string' },
              option_choice: NULLABLE_STR,
              sold_out: { type: 'boolean' },
            },
            required: ['type', 'item', 'option_choice', 'sold_out'],
            additionalProperties: false,
          },
          {
            type: 'object',
            properties: {
              type: { const: 'set_ordering_paused' },
              paused: { type: 'boolean' },
            },
            required: ['type', 'paused'],
            additionalProperties: false,
          },
          {
            type: 'object',
            properties: {
              type: { const: 'set_business_hours' },
              open_time: NULLABLE_STR,
              close_time: NULLABLE_STR,
              last_order_time: NULLABLE_STR,
              closed_weekdays: {
                anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'null' }],
              },
            },
            required: ['type', 'open_time', 'close_time', 'last_order_time', 'closed_weekdays'],
            additionalProperties: false,
          },
          {
            type: 'object',
            properties: { type: { const: 'show_overview' } },
            required: ['type'],
            additionalProperties: false,
          },
        ],
      },
    },
    unclear: { type: 'array', items: { type: 'string' } },
  },
  required: ['commands', 'unclear'],
  additionalProperties: false,
} as const

function storeText(s: VoiceCommandStore): string {
  return JSON.stringify({
    menu: s.menu.map(i => ({
      name: i.name,
      ...(i.soldOut ? { soldOut: true } : {}),
      ...(i.choices.length
        ? {
            choices: i.choices.map(c => (c.soldOut ? { name: c.name, soldOut: true } : c.name)),
          }
        : {}),
    })),
    orderingPaused: s.orderingPaused,
    hours: `${s.openTime}〜${s.closeTime}`,
    lastOrder: s.lastOrderTime ?? '閉店まで',
    closedWeekdays: s.closedWeekdays,
  })
}

/** ローカルの画面確認用（DEV_FAKE_LIFF=true でキーがないとき）。言葉の決まった形だけ拾う。 */
function devVoiceCommand(): VoiceCommandPort {
  return {
    async interpret(text, store) {
      const commands: RawCommand[] = []
      const back = /戻|再開|復活|販売中/.test(text)
      if (/売り切れ|売切|うりきれ|戻/.test(text)) {
        for (const i of store.menu) {
          if (!text.includes(i.name)) continue
          const choice = i.choices.find(c => text.includes(c.name))
          commands.push({
            type: 'set_sold_out',
            item: i.name,
            option_choice: choice?.name ?? null,
            sold_out: !back,
          })
        }
      }
      if (/受付/.test(text) && /止|終了|停止|おわ|終わ/.test(text)) commands.push({ type: 'set_ordering_paused', paused: true })
      else if (/受付/.test(text) && /再開|始め|はじめ/.test(text)) commands.push({ type: 'set_ordering_paused', paused: false })
      if (/どう|売上|様子/.test(text)) commands.push({ type: 'show_overview' })
      return { commands, unclear: commands.length ? [] : [text.slice(0, 60)] }
    },
  }
}

export function createVoiceCommand(env: AppEnv): VoiceCommandPort | null {
  if (!env.ANTHROPIC_API_KEY) return env.DEV_FAKE_LIFF === 'true' ? devVoiceCommand() : null
  const client = new Anthropic({
    apiKey: env.ANTHROPIC_API_KEY,
    timeout: 20_000,
    maxRetries: 1,
  })
  const fail = '聞き取りに失敗しました。もう一度話すか、画面から操作してください。'
  return {
    async interpret(text, store) {
      let res
      try {
        res = await client.messages.create({
          model: VOICE_MODEL,
          max_tokens: 2000,
          output_config: {
            effort: 'low',
            format: { type: 'json_schema', schema: SCHEMA as any },
          },
          system: SYSTEM,
          messages: [
            {
              role: 'user',
              content: `<store>\n${storeText(store)}\n</store>\n\n<owner_words>\n${text}\n</owner_words>`,
            },
          ],
        })
      } catch (err) {
        if (err instanceof Anthropic.RateLimitError) throw new VoiceCommandError('混み合っています。少し待ってからもう一度お試しください。')
        if (err instanceof Anthropic.APIError)
          console.error(
            JSON.stringify({
              event: 'voice_command_failed',
              status: err.status,
            }),
          )
        throw new VoiceCommandError(fail)
      }
      if (res.stop_reason === 'refusal' || res.stop_reason === 'max_tokens') throw new VoiceCommandError(fail)
      const block = res.content.find(b => b.type === 'text')
      if (!block || block.type !== 'text') throw new VoiceCommandError(fail)
      try {
        return JSON.parse(block.text) as VoiceCommandResult
      } catch {
        throw new VoiceCommandError(fail)
      }
    },
  }
}
