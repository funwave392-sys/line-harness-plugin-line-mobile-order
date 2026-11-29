/**
 * 日計（営業日ごとの売上を、税率別・支払い方法別にまとめたもの）と、会計ソフトに取り込む CSV。
 *
 * - 金額はすべて税込。値引きは伝票ごとに、税率ごとの金額の割合で分ける（端数は 10% 側）
 * - 消費税額は、営業日・税率ごとに「税込金額 × 税率 ÷ (100 + 税率)」の切り捨て
 * - 返金した伝票は売上に入れず、件数と金額を別に出す
 * - CSV にお客さまの名前・電話番号は入れない（合計だけ）
 *
 * CSV の形式（2026-11-25 に各社の公式ヘルプで確認）
 * - freee会計: 振替伝票 → インポート → 他社会計ソフトインポート（仕訳インポート）。
 *   https://support.freee.co.jp/hc/ja/articles/204847430 のテンプレート「仕訳インポート（UTF-8）.csv」の列名を使う。
 *   同じ日付・同じ伝票番号はエラーになるので、二重に取り込まれない。
 * - マネーフォワード クラウド会計: 仕訳帳インポート。
 *   https://biz.moneyforward.com/support/account/guide/import-books/ib01.html の項目名（A〜AA列）を使う。
 *   税区分の名前が違うときは、取り込みのときに対応づける画面が出る。
 */
import { badRequest } from '../lib/errors'
import { PAYMENT_METHOD_LABEL, PAYMENT_METHODS, type PaymentMethod } from './orders'

export type TaxRate = 8 | 10
export const TAX_RATES: TaxRate[] = [10, 8]
/** 支払い方法が記録されていない（0004 より前の）伝票 */
export type LedgerMethod = PaymentMethod | 'unrecorded'
export const LEDGER_METHODS: LedgerMethod[] = [...PAYMENT_METHODS, 'unrecorded']
export const LEDGER_METHOD_LABEL: Record<LedgerMethod, string> = { ...PAYMENT_METHOD_LABEL, unrecorded: '支払い方法未記録' }

export interface RateTotal {
  grossYen: number
  discountYen: number
  netYen: number
  taxYen: number
}

export interface LedgerDay {
  date: string
  checks: number
  totalYen: number
  discountYen: number
  rates: Record<TaxRate, RateTotal>
  methods: Record<LedgerMethod, { checks: number; amountYen: number }>
  /** 支払い方法 × 税率 の金額（仕訳の組み立てに使う） */
  cells: Record<LedgerMethod, Record<TaxRate, number>>
  refunded: { checks: number; amountYen: number }
}

interface CheckLine {
  date: string
  status: 'paid' | 'refunded'
  subtotal: number
  discount: number
  total: number
  method: PaymentMethod | null
  g8: number
}

const MAX_DAYS = 366

export function validateRange(from: string, to: string) {
  const re = /^\d{4}-\d{2}-\d{2}$/
  if (!re.test(from) || !re.test(to)) throw badRequest('invalid_date', '期間が正しくありません。')
  const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000
  if (Number.isNaN(days) || days < 0) throw badRequest('invalid_date', '期間の始めと終わりが逆です。')
  if (days >= MAX_DAYS) throw badRequest('range_too_long', '期間は1年以内にしてください。')
}

/** 伝票1枚を税率ごとに分ける（値引きは金額の割合で。端数は 10% 側） */
export function splitCheck(subtotal: number, discount: number, g8raw: number) {
  const g8 = Math.min(Math.max(g8raw, 0), subtotal)
  const g10 = subtotal - g8
  const d8 = subtotal > 0 ? Math.floor((discount * g8) / subtotal) : 0
  const d10 = discount - d8
  return { 8: { gross: g8, discount: d8, net: g8 - d8 }, 10: { gross: g10, discount: d10, net: g10 - d10 } }
}

export function taxIncluded(amountYen: number, rate: TaxRate) {
  return Math.floor((amountYen * rate) / (100 + rate))
}

function emptyDay(date: string): LedgerDay {
  const rate = (): RateTotal => ({ grossYen: 0, discountYen: 0, netYen: 0, taxYen: 0 })
  const methods = {} as LedgerDay['methods']
  const cells = {} as LedgerDay['cells']
  for (const m of LEDGER_METHODS) {
    methods[m] = { checks: 0, amountYen: 0 }
    cells[m] = { 8: 0, 10: 0 }
  }
  return { date, checks: 0, totalYen: 0, discountYen: 0, rates: { 8: rate(), 10: rate() }, methods, cells, refunded: { checks: 0, amountYen: 0 } }
}

export async function dailyLedger(db: D1Database, from: string, to: string): Promise<LedgerDay[]> {
  validateRange(from, to)
  const { results } = await db
    .prepare(
      `SELECT c.business_date AS date, c.status, c.subtotal_yen AS subtotal, c.discount_yen AS discount, c.total_yen AS total,
              c.payment_method AS method,
              COALESCE(SUM(CASE WHEN oi.tax_rate = 8 AND oi.cancelled = 0 AND o.status != 'cancelled' THEN oi.line_total_yen END), 0) AS g8
       FROM checks c
       LEFT JOIN orders o ON o.check_id = c.id
       LEFT JOIN order_items oi ON oi.order_id = o.id
       WHERE c.status IN ('paid', 'refunded') AND c.business_date BETWEEN ? AND ?
       GROUP BY c.id
       ORDER BY c.business_date`,
    )
    .bind(from, to)
    .all<CheckLine>()
  const days = new Map<string, LedgerDay>()
  for (const r of results) {
    const day = days.get(r.date) ?? emptyDay(r.date)
    days.set(r.date, day)
    if (r.status === 'refunded') {
      day.refunded.checks++
      day.refunded.amountYen += r.total
      continue
    }
    const parts = splitCheck(r.subtotal, r.discount, r.g8)
    const m: LedgerMethod = r.method ?? 'unrecorded'
    day.checks++
    day.totalYen += r.total
    day.discountYen += r.discount
    day.methods[m].checks++
    day.methods[m].amountYen += r.total
    for (const rate of TAX_RATES) {
      day.rates[rate].grossYen += parts[rate].gross
      day.rates[rate].discountYen += parts[rate].discount
      day.rates[rate].netYen += parts[rate].net
      day.cells[m][rate] += parts[rate].net
    }
  }
  for (const day of days.values()) for (const rate of TAX_RATES) day.rates[rate].taxYen = taxIncluded(day.rates[rate].netYen, rate)
  return [...days.values()].sort((a, b) => a.date.localeCompare(b.date))
}

// ---- CSV ----

export type CsvFormat = 'summary' | 'freee' | 'mf'
export const CSV_FORMATS: CsvFormat[] = ['summary', 'freee', 'mf']

function cell(v: string | number) {
  const s = String(v)
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}
function csv(rows: (string | number)[][]) {
  return rows.map(r => r.map(cell).join(',')).join('\r\n') + '\r\n'
}
const slash = (d: string) => d.replace(/-/g, '/')
const denpyoNo = (d: string) => d.replace(/-/g, '')

/** 借方（入ってきたお金）の勘定科目。現金以外は売掛金にして、補助科目で分ける */
function debitAccount(m: LedgerMethod): { account: string; sub: string } {
  if (m === 'cash') return { account: '現金', sub: '' }
  return { account: '売掛金', sub: m === 'unrecorded' ? '支払方法未記録' : LEDGER_METHOD_LABEL[m] }
}

interface JournalSide {
  account: string
  sub: string
  amount: number
  tax?: { rate: TaxRate; yen: number }
}

/** 1日分の仕訳: 借方＝支払い方法ごと、貸方＝税率ごとの売上高。貸借の合計は同じ */
export function dayJournal(day: LedgerDay): { debit: JournalSide[]; credit: JournalSide[] } {
  const debit = LEDGER_METHODS.filter(m => day.methods[m].amountYen > 0).map(m => ({ ...debitAccount(m), amount: day.methods[m].amountYen }))
  const credit = TAX_RATES.filter(r => day.rates[r].netYen > 0).map(r => ({
    account: '売上高',
    sub: '',
    amount: day.rates[r].netYen,
    tax: { rate: r, yen: day.rates[r].taxYen },
  }))
  return { debit, credit }
}

const memo = (day: LedgerDay) => `Zerdy 日計 ${day.date}（会計${day.checks}件）`

function summaryCsv(days: LedgerDay[]) {
  const head = [
    '営業日',
    '会計件数',
    '売上合計（税込）',
    '10%対象（税込）',
    'うち消費税10%',
    '8%軽減対象（税込）',
    'うち消費税8%',
    '値引き',
    ...LEDGER_METHODS.map(m => LEDGER_METHOD_LABEL[m]),
    '返金件数',
    '返金額',
  ]
  const rows = days.map(d => [
    d.date,
    d.checks,
    d.totalYen,
    d.rates[10].netYen,
    d.rates[10].taxYen,
    d.rates[8].netYen,
    d.rates[8].taxYen,
    d.discountYen,
    ...LEDGER_METHODS.map(m => d.methods[m].amountYen),
    d.refunded.checks,
    d.refunded.amountYen,
  ])
  // Excel で文字化けしないよう BOM を付ける
  return '﻿' + csv([head, ...rows])
}

const FREEE_TAX: Record<TaxRate, string> = { 10: '課税売上10%', 8: '課税売上8%（軽）' }

function freeeCsv(days: LedgerDay[]) {
  const head = ['[表題行]', '日付', '伝票番号', '借方勘定科目', '借方補助科目', '借方金額', '借方税区分', '借方税額', '貸方勘定科目', '貸方補助科目', '貸方金額', '貸方税区分', '貸方税額', '摘要']
  const rows: (string | number)[][] = [head]
  for (const day of days) {
    const { debit, credit } = dayJournal(day)
    const n = Math.max(debit.length, credit.length)
    for (let i = 0; i < n; i++) {
      const d = debit[i]
      const c = credit[i]
      rows.push([
        '[明細行]',
        slash(day.date),
        denpyoNo(day.date),
        d?.account ?? '',
        d?.sub ?? '',
        d ? d.amount : '',
        d ? '対象外' : '',
        d ? 0 : '',
        c?.account ?? '',
        c?.sub ?? '',
        c ? c.amount : '',
        c?.tax ? FREEE_TAX[c.tax.rate] : '',
        c?.tax ? c.tax.yen : '',
        memo(day),
      ])
    }
  }
  // freee のテンプレート（UTF-8）と同じく BOM なし
  return csv(rows)
}

const MF_TAX: Record<TaxRate, string> = { 10: '課税売上 10%', 8: '課税売上 (軽)8%' }
const MF_HEAD = [
  '取引No',
  '取引日',
  '借方勘定科目',
  '借方補助科目',
  '借方部門',
  '借方取引先',
  '借方税区分',
  '借方インボイス',
  '借方金額(円)',
  '借方税額',
  '貸方勘定科目',
  '貸方補助科目',
  '貸方部門',
  '貸方取引先',
  '貸方税区分',
  '貸方インボイス',
  '貸方金額(円)',
  '貸方税額',
  '摘要',
  '仕訳メモ',
  'タグ',
  'MF仕訳タイプ',
  '決算整理仕訳',
  '作成日時',
  '作成者',
  '最終更新日時',
  '最終更新者',
]

function mfCsv(days: LedgerDay[]) {
  const rows: (string | number)[][] = [MF_HEAD]
  for (const day of days) {
    const { debit, credit } = dayJournal(day)
    const n = Math.max(debit.length, credit.length)
    for (let i = 0; i < n; i++) {
      const d = debit[i]
      const c = credit[i]
      rows.push([
        denpyoNo(day.date),
        slash(day.date),
        d?.account ?? '',
        d?.sub ?? '',
        '',
        '',
        d ? '対象外' : '',
        '',
        d ? d.amount : '',
        '',
        c?.account ?? '',
        c?.sub ?? '',
        '',
        '',
        c?.tax ? MF_TAX[c.tax.rate] : '',
        '',
        c ? c.amount : '',
        '',
        memo(day),
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        '',
      ])
    }
  }
  return '﻿' + csv(rows)
}

export function ledgerCsv(days: LedgerDay[], format: CsvFormat) {
  if (format === 'freee') return freeeCsv(days)
  if (format === 'mf') return mfCsv(days)
  return summaryCsv(days)
}
