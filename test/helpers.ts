import { createApp } from '../src/app'
import { tableQrToken } from '../src/auth/tokens'
import { unauthorized } from '../src/lib/errors'
import { hashPassword, newId } from '../src/lib/crypto'
import type { AppEnv } from '../src/env'
import { D1Shim } from './d1-shim'
import { FakeHarness, FakeMemberCard, FakeVoiceCommand, FakeVoiceParser } from './fakes'

export const ORIGIN = 'https://order.example.test'
export const OWNER_PASSWORD = 'owner-password-123'
export const STAFF_PASSWORD = 'staff-password-123'

let passwordHashes: { owner: string; staff: string } | null = null

/** U + 英数字32桁の LINE ユーザーID */
export function lineUserId(n: number): string {
  return `U${n.toString(16).padStart(32, '0')}`
}

export type ReqInit = RequestInit & {
  json?: unknown
  cookie?: string
  bearer?: string
  origin?: string | null
  table?: string
  key?: string
}

export interface TestCtx {
  env: AppEnv
  db: D1Database
  harness: FakeHarness
  memberCard: FakeMemberCard
  voice: FakeVoiceParser
  voiceCmd: FakeVoiceCommand
  /** false にすると Claude API のキーがない状態 */
  voiceKey: { set: boolean }
  clock: { now: Date }
  req: (path: string, init?: ReqInit) => Promise<Response>
  call: <T = any>(path: string, init?: ReqInit) => Promise<T>
  login: (loginId: string, password: string) => Promise<string>
  session: (userNo: number, name?: string) => Promise<string>
  ownerCookie: string
  staffCookie: string
}

export async function setup(overrides: Partial<AppEnv> = {}): Promise<TestCtx> {
  const sqlite = new D1Shim().migrate()
  const db = sqlite.asD1()
  const env: AppEnv = {
    DB: db,
    LINE_HARNESS_API_URL: 'https://harness.example.test',
    LINE_ACCOUNT_ID: 'acc-1',
    DRY_RUN: 'false',
    LIFF_ID: '1234567890-abcdefgh',
    LINE_LOGIN_CHANNEL_ID: '1234567890',
    MEMBER_CARD_API_URL: 'https://card.example.test',
    MEMBER_CARD_STORE_ID: 'store-main',
    LINE_HARNESS_API_KEY: 'test-api-key',
    QR_SIGNING_SECRET: 'q'.repeat(40),
    SESSION_SECRET: 's'.repeat(40),
    MEMBER_CARD_API_SECRET: 'm'.repeat(40),
    ...overrides,
  }
  const harness = new FakeHarness()
  const memberCard = new FakeMemberCard()
  const voice = new FakeVoiceParser()
  const voiceCmd = new FakeVoiceCommand()
  const voiceKey = { set: true }
  const clock = { now: new Date('2026-11-16T03:00:00.000Z') } // 日本時間 月曜 12:00
  const app = createApp({
    harness: () => harness,
    memberCard: () => memberCard,
    voiceParser: () => (voiceKey.set ? voice : null),
    voiceCommand: () => (voiceKey.set ? voiceCmd : null),
    // LINEの検証APIの代わり: "ok:<userId>:<name>" だけを正しいトークンとして扱う
    verifyLiffIdToken: async (_env, idToken) => {
      const [tag, userId, ...name] = idToken.split(':')
      if (tag !== 'ok' || !userId) throw unauthorized('LINEのログイン情報を確認できませんでした。')
      return { lineUserId: userId, displayName: name.length ? name.join(':') : null }
    },
    now: () => new Date(clock.now),
  })

  const req: TestCtx['req'] = async (path, init = {}) => {
    const headers = new Headers(init.headers)
    if (init.json !== undefined) headers.set('Content-Type', 'application/json')
    if (init.cookie) headers.set('Cookie', init.cookie)
    if (init.bearer) headers.set('Authorization', `Bearer ${init.bearer}`)
    if (init.table) headers.set('X-Table-Session', init.table)
    if (init.key) headers.set('Idempotency-Key', init.key)
    if (init.origin !== null) headers.set('Origin', init.origin ?? ORIGIN)
    const pending: Promise<unknown>[] = []
    const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException: () => {}, props: {} }
    const method = init.method ?? (init.json !== undefined ? 'POST' : 'GET')
    const res = await app.request(
      `${ORIGIN}${path}`,
      { ...init, method, headers, body: init.json !== undefined ? JSON.stringify(init.json) : init.body },
      env,
      ctx as unknown as ExecutionContext,
    )
    await Promise.all(pending) // レスポンス後の送信も待つ
    return res
  }

  const call = async <T = any>(path: string, init?: ReqInit): Promise<T> => {
    const res = await req(path, init)
    const body = await res.json()
    if (!res.ok) throw new Error(`${path} ${res.status} ${JSON.stringify(body)}`)
    return body as T
  }

  if (!passwordHashes) passwordHashes = { owner: await hashPassword(OWNER_PASSWORD), staff: await hashPassword(STAFF_PASSWORD) }
  const nowIso = clock.now.toISOString()
  await db.batch([
    db
      .prepare("INSERT INTO staff (id, login_id, display_name, password_hash, role, created_at, updated_at) VALUES (?, 'owner', 'オーナー', ?, 'owner', ?, ?)")
      .bind(newId(), passwordHashes.owner, nowIso, nowIso),
    db
      .prepare("INSERT INTO staff (id, login_id, display_name, password_hash, role, created_at, updated_at) VALUES (?, 'staff1', 'スタッフ1', ?, 'staff', ?, ?)")
      .bind(newId(), passwordHashes.staff, nowIso, nowIso),
  ])

  const login = async (loginId: string, password: string) => {
    const res = await req('/api/auth/login', { json: { loginId, password } })
    if (res.status !== 200) throw new Error(`login failed ${res.status} ${await res.text()}`)
    return (res.headers.get('Set-Cookie') ?? '').split(';')[0]
  }
  const session = async (userNo: number, name = `お客さま${userNo}`) => {
    const r = await call<{ sessionToken: string }>('/api/liff/session', { json: { idToken: `ok:${lineUserId(userNo)}:${name}` } })
    return r.sessionToken
  }

  const t: TestCtx = { env, db, harness, memberCard, voice, voiceCmd, voiceKey, clock, req, call, login, session, ownerCookie: '', staffCookie: '' }
  t.ownerCookie = await login('owner', OWNER_PASSWORD)
  t.staffCookie = await login('staff1', STAFF_PASSWORD)
  return t
}

let keySeq = 0
export const key = () => `test-key-${++keySeq}-${Math.random().toString(36).slice(2)}`

/** 最初の設定・メニュー・テーブルを入れたお店 */
export async function setupStore(mode: 'dine_in' | 'takeout' | 'both' = 'both', overrides: Partial<AppEnv> = {}) {
  const t = await setup(overrides)
  const owner = { cookie: t.ownerCookie }
  await t.call('/api/admin/config', { ...owner, method: 'PUT', json: { serviceMode: mode, storeName: 'テスト食堂' } })
  const food = (await t.call('/api/admin/categories', { ...owner, json: { name: 'お食事', sortOrder: 1 } })).id as string
  const drink = (await t.call('/api/admin/categories', { ...owner, json: { name: 'ドリンク', sortOrder: 2 } })).id as string
  const karaage = (
    await t.call('/api/admin/items', {
      ...owner,
      json: {
        categoryId: food,
        name: '唐揚げ定食',
        priceYen: 980,
        optionGroups: [
          { name: 'ごはん', minSelect: 1, maxSelect: 1, choices: [{ name: '普通' }, { name: '大盛り', priceDeltaYen: 100 }] },
          { name: 'トッピング', minSelect: 0, maxSelect: 2, choices: [{ name: '温玉', priceDeltaYen: 80 }, { name: 'ネギ', priceDeltaYen: 50 }] },
        ],
      },
    })
  ).id as string
  const beer = (await t.call('/api/admin/items', { ...owner, json: { categoryId: drink, name: '生ビール', priceYen: 600, forTakeout: false } })).id as string
  const lunch = (
    await t.call('/api/admin/items', {
      ...owner,
      json: { categoryId: food, name: 'ランチ丼', priceYen: 800, availableFrom: '11:00', availableTo: '14:00' },
    })
  ).id as string
  const table1 = (await t.call('/api/admin/tables', { ...owner, json: { label: 'A1', seats: 4 } })).id as string
  const table2 = (await t.call('/api/admin/tables', { ...owner, json: { label: 'A2', seats: 2 } })).id as string
  const menu = (await t.call('/api/admin/menu', owner)).categories
  const choice = (item: string, name: string) =>
    menu
      .flatMap((c: any) => c.items)
      .find((i: any) => i.id === item)
      .optionGroups.flatMap((g: any) => g.choices)
      .find((c: any) => c.name === name).id as string
  return { t, ids: { food, drink, karaage, beer, lunch, table1, table2 }, choice }
}

export async function tableToken(t: TestCtx, tableId: string) {
  const row = await t.db.prepare('SELECT qr_version FROM tables WHERE id = ?').bind(tableId).first<{ qr_version: number }>()
  return tableQrToken(t.env.QR_SIGNING_SECRET!, tableId, row!.qr_version)
}

/** お客さまがテーブルのQRを読んで席に着く */
export async function joinTable(t: TestCtx, userNo: number, tableId: string) {
  const bearer = await t.session(userNo)
  const r = await t.call('/api/table/join', { bearer, json: { tableToken: await tableToken(t, tableId) } })
  return { bearer, table: r.tableSession as string }
}

export async function outbox(t: TestCtx) {
  const { results } = await t.db.prepare('SELECT * FROM outbox ORDER BY created_at, rowid').all<any>()
  return results.map(r => ({ ...r, payload: JSON.parse(r.payload), result: r.result ? JSON.parse(r.result) : null }))
}
