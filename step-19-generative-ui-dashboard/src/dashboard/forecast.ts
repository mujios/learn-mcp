/**
 * A deliberately simple sales forecast: a straight line (least squares)
 * through the complete months of history, carried forward. It is easy to
 * explain to a shop owner and honest about what it is: the panel says it is
 * a trend, not a promise, and refuses with fewer than three months.
 */
import { nextMonth } from "./period";

export type MonthValue = { month: string; revenue: number };
export type Forecast =
  | { ok: true; history: MonthValue[]; projected: MonthValue[]; monthlyChange: number }
  | { ok: false; reason: string };

export const MIN_HISTORY_MONTHS = 3;

/**
 * `history` is month-by-month revenue, oldest first. `currentMonth` (YYYY-MM)
 * and anything after it are left out: a month still in progress would drag
 * the line down.
 */
export function forecastRevenue(history: MonthValue[], currentMonth: string, horizon = 3): Forecast {
  const complete = history.filter((h) => h.month < currentMonth);
  if (complete.length < MIN_HISTORY_MONTHS) {
    return { ok: false, reason: `A forecast needs at least ${MIN_HISTORY_MONTHS} complete months of sales; this period has ${complete.length}.` };
  }
  const n = complete.length;
  const xs = complete.map((_, i) => i);
  const ys = complete.map((h) => h.revenue);
  const meanX = xs.reduce((a, b) => a + b, 0) / n;
  const meanY = ys.reduce((a, b) => a + b, 0) / n;
  const covariance = xs.reduce((sum, x, i) => sum + (x - meanX) * (ys[i]! - meanY), 0);
  const variance = xs.reduce((sum, x) => sum + (x - meanX) ** 2, 0);
  const slope = variance === 0 ? 0 : covariance / variance;
  const intercept = meanY - slope * meanX;

  const projected: MonthValue[] = [];
  let month = complete[n - 1]!.month;
  for (let k = 1; k <= horizon; k++) {
    month = nextMonth(month);
    // Sales can't go below zero, whatever the line says.
    projected.push({ month, revenue: Math.max(0, Math.round(intercept + slope * (n - 1 + k))) });
  }
  return { ok: true, history: complete, projected, monthlyChange: Math.round(slope) };
}
