import type { ContentfulStatusCode } from 'hono/utils/http-status'

/** 画面に返すエラー。message は利用者に見せてよい日本語。 */
export class AppError extends Error {
  constructor(
    readonly status: ContentfulStatusCode,
    readonly code: string,
    message: string,
    readonly extra?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'AppError'
  }
}

export const badRequest = (code: string, message: string) => new AppError(400, code, message)
export const unauthorized = (message = 'ログインしてください。') => new AppError(401, 'unauthorized', message)
export const forbidden = (message = 'この操作をする権限がありません。') => new AppError(403, 'forbidden', message)
export const notFound = (message = '見つかりません。') => new AppError(404, 'not_found', message)
export const conflict = (code: string, message: string) => new AppError(409, code, message)

/** D1 の制約違反かどうか（メッセージで判定） */
export function isConstraintError(err: unknown, fragment?: string): boolean {
  const msg = err instanceof Error ? `${err.message} ${String((err as { cause?: unknown }).cause ?? '')}` : String(err)
  if (!/constraint|UNIQUE|CHECK/i.test(msg)) return false
  return fragment ? msg.includes(fragment) : true
}
