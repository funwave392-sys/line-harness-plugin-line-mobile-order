import { HarnessCallError, type HarnessFriend, type HarnessPort } from '../src/harness/client'
import { MemberCardError, type EarnRequest, type MemberCardPort } from '../src/integrations/member-card'
import type { VoiceCommandPort, VoiceCommandResult, VoiceCommandStore } from '../src/integrations/voice-command'
import type { VoiceMenuItem, VoiceParseResult, VoiceParserPort } from '../src/integrations/voice-order'

/** L Harness の偽物。呼び出しを記録し、失敗を注入できる。冪等キーの再生も本体と同じように扱う。 */
export class FakeHarness implements HarnessPort {
  friends = new Map<string, HarnessFriend>()
  messages: { friendId: string; text: string; key: string }[] = []
  private usedKeys = new Set<string>()
  failNextSend = 0

  addFriend(lineUserId: string, isFollowing = true): HarnessFriend {
    const f: HarnessFriend = { id: `friend-${lineUserId.slice(-6)}`, lineUserId, lineAccountId: 'acc-1', isFollowing }
    this.friends.set(f.id, f)
    return f
  }

  async findFriendByLineUserId(lineUserId: string) {
    return [...this.friends.values()].find(f => f.lineUserId === lineUserId) ?? null
  }

  async sendText(friendId: string, text: string, key: string) {
    if (this.failNextSend > 0) {
      this.failNextSend--
      throw new HarnessCallError('sendText: HTTP 503', 503, null, true)
    }
    if (this.usedKeys.has(key)) return
    this.usedKeys.add(key)
    this.messages.push({ friendId, text, key })
  }
}

/** 会員カードのポイントAPIの偽物（仕様どおり: 冪等キー、残高不足、記録なし）。1ポイント=100円。 */
export class FakeMemberCard implements MemberCardPort {
  balances = new Map<string, number>()
  earns = new Map<string, { req: EarnRequest; points: number; reversed: boolean }>()
  calls: string[] = []
  failNext: { status: number; code: string } | null = null

  async earn(req: EarnRequest, key: string) {
    this.calls.push(`earn:${key}`)
    this.maybeFail()
    const same = (a: EarnRequest) => JSON.stringify({ ...a, displayName: undefined })
    const prev = this.earns.get(key)
    if (prev) {
      if (same(prev.req) !== same(req)) throw new MemberCardError('422', 422, 'idempotency_key_reused', false)
      return {
        operationId: key,
        replayed: true,
        memberCreated: false,
        amountYen: req.amountYen,
        earnedPoints: prev.points,
        balanceAfter: this.balances.get(req.lineUserId) ?? 0,
      }
    }
    const points = Math.floor(req.amountYen / 100)
    const created = !this.balances.has(req.lineUserId)
    const bal = (this.balances.get(req.lineUserId) ?? 0) + points
    this.balances.set(req.lineUserId, bal)
    this.earns.set(key, { req, points, reversed: false })
    return { operationId: key, replayed: false, memberCreated: created, amountYen: req.amountYen, earnedPoints: points, balanceAfter: bal }
  }

  async reverse(originalKey: string, _reason: string, key: string) {
    this.calls.push(`reverse:${key}`)
    this.maybeFail()
    const e = this.earns.get(originalKey)
    if (!e) throw new MemberCardError('404', 404, 'operation_not_found', false)
    const bal = this.balances.get(e.req.lineUserId) ?? 0
    if (e.reversed) return { operationId: key, replayed: true, reversedPoints: e.points, balanceAfter: bal }
    if (bal < e.points) throw new MemberCardError('409', 409, 'insufficient_balance', false, { balance: bal, required: e.points })
    this.balances.set(e.req.lineUserId, bal - e.points)
    e.reversed = true
    return { operationId: key, replayed: false, reversedPoints: e.points, balanceAfter: bal - e.points }
  }

  private maybeFail() {
    if (this.failNext) {
      const f = this.failNext
      this.failNext = null
      throw new MemberCardError(`HTTP ${f.status}`, f.status, f.code, f.status >= 500 || f.code === 'member_busy')
    }
  }
}

/** 「話して注文」の AI の偽物。次に返す答えを決められる。受け取ったメニューと文を記録する。 */
export class FakeVoiceParser implements VoiceParserPort {
  next: VoiceParseResult | Error = { lines: [], unmatched: [], allergyMentions: [] }
  calls: { text: string; menu: VoiceMenuItem[] }[] = []
  async parse(text: string, menu: VoiceMenuItem[]) {
    this.calls.push({ text, menu })
    if (this.next instanceof Error) throw this.next
    return this.next
  }
}

/** 管理画面の「声で指示」の AI の偽物。次に返す答えを決められる。 */
export class FakeVoiceCommand implements VoiceCommandPort {
  next: VoiceCommandResult | Error = { commands: [], unclear: [] }
  calls: { text: string; store: VoiceCommandStore }[] = []
  async interpret(text: string, store: VoiceCommandStore) {
    this.calls.push({ text, store })
    if (this.next instanceof Error) throw this.next
    return this.next
  }
}
