/**
 * The period-over-period delta (OP-152, contract §9.11).
 *
 * The one arithmetic fact that decides whether the dashboard is readable is
 * what a **zero previous period** means: `(current - 0) / 0` is `Infinity`, and
 * `0 / 0` is `NaN`. Twenty-nine unreadable cells is a dashboard nobody trusts,
 * so the delta is `null` there and the client renders "no comparison"
 * (ADR-1023 §D2).
 */

/** One metric's totals for the requested window and the window before it. */
export interface PeriodComparison {
  /** The total over the requested window. */
  readonly current: number;
  /** The total over the previous window of the same length. */
  readonly previous: number;
  /** The signed percentage change, or `null` when there is nothing to compare. */
  readonly deltaPercent: number | null;
}

/**
 * The signed percentage change between two periods, rounded to one decimal.
 *
 * @param current - The requested window's total.
 * @param previous - The previous window's total.
 * @returns `((current − previous) / previous) × 100` rounded to one decimal
 *   place, or `null` when `previous` is zero (including when `current` is also
 *   zero, because `0 / 0` is equally unreadable).
 */
export function periodOverPeriodDelta(current: number, previous: number): number | null {
  if (previous === 0) {
    return null;
  }
  return Math.round(((current - previous) / previous) * 1000) / 10;
}

/**
 * Compare one metric's two periods.
 *
 * @param current - The requested window's total.
 * @param previous - The previous window's total.
 * @returns Both operands beside their delta, because the client shows the raw
 *   counts next to the percentage.
 */
export function comparePeriods(current: number, previous: number): PeriodComparison {
  return { current, previous, deltaPercent: periodOverPeriodDelta(current, previous) };
}
