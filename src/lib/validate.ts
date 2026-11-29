import { badRequest } from './errors'

export function asObject(v: unknown): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw badRequest('invalid_body', '送信内容が正しくありません。')
  return v as Record<string, unknown>
}

export function int(
  v: unknown,
  field: string,
  opts: { min?: number; max?: number; optional?: boolean } = {},
): number | undefined {
  if (v === undefined || v === null || v === '') {
    if (opts.optional) return undefined
    throw badRequest('invalid_' + field, `${field} を入力してください。`)
  }
  const n = typeof v === 'string' ? Number(v) : v
  if (typeof n !== 'number' || !Number.isInteger(n)) throw badRequest('invalid_' + field, `${field} は整数で入力してください。`)
  if (opts.min !== undefined && n < opts.min) throw badRequest('invalid_' + field, `${field} は ${opts.min} 以上にしてください。`)
  if (opts.max !== undefined && n > opts.max) throw badRequest('invalid_' + field, `${field} は ${opts.max} 以下にしてください。`)
  return n
}

export function reqInt(v: unknown, field: string, opts: { min?: number; max?: number } = {}): number {
  return int(v, field, opts) as number
}

export function str(
  v: unknown,
  field: string,
  opts: { min?: number; max?: number; optional?: boolean; pattern?: RegExp } = {},
): string | undefined {
  if (v === undefined || v === null || (typeof v === 'string' && v.trim() === '')) {
    if (opts.optional) return undefined
    throw badRequest('invalid_' + field, `${field} を入力してください。`)
  }
  if (typeof v !== 'string') throw badRequest('invalid_' + field, `${field} は文字列で入力してください。`)
  const s = v.trim()
  if (opts.min !== undefined && s.length < opts.min) throw badRequest('invalid_' + field, `${field} は ${opts.min} 文字以上にしてください。`)
  if (opts.max !== undefined && s.length > opts.max) throw badRequest('invalid_' + field, `${field} は ${opts.max} 文字以内にしてください。`)
  if (opts.pattern && !opts.pattern.test(s)) throw badRequest('invalid_' + field, `${field} の形式が正しくありません。`)
  return s
}

export function reqStr(v: unknown, field: string, opts: { min?: number; max?: number; pattern?: RegExp } = {}): string {
  return str(v, field, opts) as string
}

export function bool(v: unknown, field: string): boolean {
  if (typeof v !== 'boolean') throw badRequest('invalid_' + field, `${field} は true / false で指定してください。`)
  return v
}
