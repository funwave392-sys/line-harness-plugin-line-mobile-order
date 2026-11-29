/**
 * MCP（Model Context Protocol）の入り口。Streamable HTTP の「状態を持たない」形で、POST の JSON-RPC に JSON で答える。
 * 認証は OAuth のアクセストークン（auth/oauth.ts）。トークンがなければ 401 と、許可の手順のありかを返す。
 */
import { Hono } from 'hono'
import { afterResponse, type HonoEnv } from '../context'
import { actorFromAccessToken } from '../auth/oauth'
import { processOutbox } from '../jobs/dispatcher'
import { TOOLS, ToolError, type ToolContext } from './tools'

const SUPPORTED_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
const SERVER_INFO = { name: 'zerdy', title: 'Zerdy（LINEモバイルオーダー）', version: '0.1.0' }
const INSTRUCTIONS = [
  'Zerdy は飲食店の LINE モバイルオーダーです。あなたはオーナーの代わりに、メニュー・売り切れ・売上・営業時間・受付停止・LINE通知を操作できます。',
  '金額はすべて税込の円です。日付は日本時間の営業日（朝5時切り替え）です。',
  '商品やカテゴリは名前で指定できます。候補が複数あると言われたら、オーナーにどれか確かめてください。',
  '返金・取り消しは戻せません。1回目の呼び出しで返る内容をオーナーにそのまま伝え、はっきり了承を得てから confirm_token を付けて呼び直してください。了承がなければ実行しないでください。',
  'お客さまへのLINE通知は1通ごとに通数（料金）を使います。オンにするときはオーナーにそのことを伝えてください。',
].join('\n')

type Rpc = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> }

function rpcResult(id: Rpc['id'], result: unknown) {
  return { jsonrpc: '2.0', id: id ?? null, result }
}

function rpcError(id: Rpc['id'], code: number, message: string) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } }
}

export const mcpRoutes = new Hono<HonoEnv>()

mcpRoutes.get('/', c => c.json(rpcError(null, -32000, 'このサーバーは POST だけを受け付けます。'), 405, { Allow: 'POST' }))
mcpRoutes.delete('/', c => c.body(null, 405, { Allow: 'POST' }))

mcpRoutes.post('/', async c => {
  const origin = new URL(c.req.url).origin
  // ブラウザから別のサイト経由で呼ばれないように（DNS リバインディング対策）
  const reqOrigin = c.req.header('Origin')
  if (reqOrigin && reqOrigin !== origin && !/^https:\/\/([a-z0-9-]+\.)*claude\.ai$/.test(reqOrigin)) {
    return c.json(rpcError(null, -32000, 'この接続元からは使えません。'), 403)
  }
  const deps = c.get('deps')
  const now = deps.now()
  const actor = await actorFromAccessToken(c.env.DB, c.req.header('Authorization'), now)
  if (!actor) {
    return c.json(rpcError(null, -32001, 'Zerdy の許可が必要です。'), 401, {
      'WWW-Authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
    })
  }
  const raw = await c.req.text()
  if (raw.length > 256 * 1024) return c.json(rpcError(null, -32600, '本文が大きすぎます。'), 413)
  let msg: Rpc
  try {
    msg = JSON.parse(raw)
  } catch {
    return c.json(rpcError(null, -32700, 'JSON を読み取れませんでした。'), 400)
  }
  if (Array.isArray(msg) || typeof msg !== 'object' || msg === null || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return c.json(rpcError(null, -32600, 'JSON-RPC 2.0 の要求を1つずつ送ってください。'), 400)
  }
  // 通知（id なし）は受け取るだけ
  if (msg.id === undefined) return c.body(null, 202)

  switch (msg.method) {
    case 'initialize': {
      const asked = String(msg.params?.protocolVersion ?? '')
      return c.json(
        rpcResult(msg.id, {
          protocolVersion: SUPPORTED_VERSIONS.includes(asked) ? asked : SUPPORTED_VERSIONS[1],
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions: INSTRUCTIONS,
        }),
      )
    }
    case 'ping':
      return c.json(rpcResult(msg.id, {}))
    case 'tools/list':
      return c.json(
        rpcResult(msg.id, {
          tools: TOOLS.map(t => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema, annotations: { title: t.title, ...t.annotations } })),
        }),
      )
    case 'tools/call': {
      const name = String(msg.params?.name ?? '')
      const tool = TOOLS.find(t => t.name === name)
      if (!tool) return c.json(rpcError(msg.id, -32602, `「${name}」という操作はありません。`))
      const args = (msg.params?.arguments ?? {}) as Record<string, unknown>
      if (typeof args !== 'object' || Array.isArray(args)) return c.json(rpcError(msg.id, -32602, 'arguments はオブジェクトで指定してください。'))
      const ctx: ToolContext = {
        env: c.env,
        db: c.env.DB,
        actor,
        now,
        kick: () => afterResponse(c, () => processOutbox(c.env, { harness: deps.harness(c.env), memberCard: deps.memberCard(c.env) }, deps.now())),
      }
      try {
        const result = await tool.run(ctx, args)
        return c.json(
          rpcResult(msg.id, {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
            structuredContent: result,
            isError: false,
          }),
        )
      } catch (err) {
        if (err instanceof ToolError) {
          return c.json(rpcResult(msg.id, { content: [{ type: 'text', text: err.message }], isError: true }))
        }
        console.error(JSON.stringify({ event: 'mcp_tool_failed', tool: name, error: String(err) }))
        return c.json(rpcResult(msg.id, { content: [{ type: 'text', text: 'Zerdy でエラーが起きました。少し待ってからもう一度お試しください。' }], isError: true }))
      }
    }
    default:
      return c.json(rpcError(msg.id, -32601, `「${msg.method}」には対応していません。`))
  }
})
