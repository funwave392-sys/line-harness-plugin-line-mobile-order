/**
 * テスト用: Node.js 組み込みの SQLite（node:sqlite）で D1 の API を再現する。
 * - batch() は1つのトランザクション（途中で失敗したら全部取り消し）= D1 と同じ
 * - 制約違反のエラーメッセージは SQLite のものがそのまま出る（D1 と同じ文言を含む）
 * workerd を起動せずにテストできるため、Windows の環境差の影響を受けにくい。
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'

type Param = string | number | bigint | null | Uint8Array

function norm(v: unknown): Param {
  if (v === undefined) throw new Error('D1_TYPE_ERROR: undefined は bind できません')
  if (typeof v === 'boolean') return v ? 1 : 0
  return v as Param
}

class ShimStatement {
  constructor(
    private readonly db: DatabaseSync,
    readonly sql: string,
    private readonly params: Param[] = [],
  ) {}

  bind(...values: unknown[]): ShimStatement {
    return new ShimStatement(this.db, this.sql, values.map(norm))
  }

  private stmt(): StatementSync {
    return this.db.prepare(this.sql)
  }

  returnsRows(): boolean {
    return this.stmt().columns().length > 0
  }

  async first<T = Record<string, unknown>>(col?: string): Promise<T | null> {
    const row = this.stmt().get(...this.params) as Record<string, unknown> | undefined
    if (!row) return null
    return (col ? row[col] : { ...row }) as T
  }

  allSync<T>() {
    const rows = this.stmt().all(...this.params) as Record<string, unknown>[]
    return { results: rows.map(r => ({ ...r })) as T[], success: true, meta: { changes: 0 } }
  }

  runSync() {
    const r = this.stmt().run(...this.params)
    return { results: [], success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } }
  }

  async all<T = Record<string, unknown>>() {
    return this.allSync<T>()
  }

  async run() {
    return this.runSync()
  }

  async raw() {
    return (this.stmt().all(...this.params) as Record<string, unknown>[]).map(r => Object.values(r))
  }
}

export class D1Shim {
  readonly sqlite: DatabaseSync

  constructor() {
    this.sqlite = new DatabaseSync(':memory:')
  }

  prepare(sql: string): ShimStatement {
    return new ShimStatement(this.sqlite, sql)
  }

  async batch(statements: ShimStatement[]) {
    this.sqlite.exec('BEGIN')
    try {
      const out = statements.map(s => (s.returnsRows() ? s.allSync() : s.runSync()))
      this.sqlite.exec('COMMIT')
      return out
    } catch (err) {
      this.sqlite.exec('ROLLBACK')
      throw err
    }
  }

  async exec(sql: string) {
    this.sqlite.exec(sql)
    return { count: 0, duration: 0 }
  }

  /** migrations/ の SQL を順に流す */
  migrate(dir = join(__dirname, '..', 'migrations')) {
    for (const f of readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) {
      this.sqlite.exec(readFileSync(join(dir, f), 'utf8'))
    }
    return this
  }

  asD1(): D1Database {
    return this as unknown as D1Database
  }
}
