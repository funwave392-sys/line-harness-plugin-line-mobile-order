import { newId } from '../lib/crypto'

export interface Actor {
  id: string
  loginId: string
  role: 'owner' | 'staff'
  displayName: string
}

/** 操作ログの書き込み文。変更と同じ batch に入れて、変更と記録がずれないようにする。 */
export function auditStatement(
  db: D1Database,
  actor: Actor | null,
  action: string,
  target: { type?: string; id?: string } = {},
  detail: unknown = null,
  nowIso: string,
): D1PreparedStatement {
  return db
    .prepare(
      'INSERT INTO audit_logs (id, staff_id, staff_login_id, action, target_type, target_id, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .bind(
      newId(),
      actor?.id ?? null,
      actor?.loginId ?? null,
      action,
      target.type ?? null,
      target.id ?? null,
      detail === null ? null : JSON.stringify(detail),
      nowIso,
    )
}
