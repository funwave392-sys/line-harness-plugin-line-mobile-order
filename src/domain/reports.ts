/** 売上の集計（管理画面と Claude 連携で共通） */

export async function salesReport(db: D1Database, from: string, to: string) {
  const [daily, items] = await db.batch([
    db
      .prepare(
        `SELECT business_date AS date, kind, COUNT(*) AS checks, SUM(total_yen) AS totalYen, SUM(discount_yen) AS discountYen
         FROM checks WHERE status = 'paid' AND business_date BETWEEN ? AND ? GROUP BY business_date, kind ORDER BY business_date`,
      )
      .bind(from, to),
    db
      .prepare(
        `SELECT oi.name, SUM(oi.quantity) AS quantity, SUM(oi.line_total_yen) AS amountYen
         FROM order_items oi JOIN orders o ON o.id = oi.order_id JOIN checks c ON c.id = o.check_id
         WHERE c.status = 'paid' AND c.business_date BETWEEN ? AND ? AND oi.cancelled = 0
         GROUP BY oi.name ORDER BY amountYen DESC LIMIT 50`,
      )
      .bind(from, to),
  ])
  const d = daily.results as { date: string; kind: string; checks: number; totalYen: number; discountYen: number }[]
  return {
    from,
    to,
    totalYen: d.reduce((s, r) => s + r.totalYen, 0),
    checks: d.reduce((s, r) => s + r.checks, 0),
    daily: d,
    items: items.results as { name: string; quantity: number; amountYen: number }[],
  }
}
