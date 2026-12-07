import { describe, expect, it } from "vitest";

import { comparePeriods, periodOverPeriodDelta } from "@/server/analytics/platform-delta";

/**
 * Unit — the period-over-period delta (OP-152 U1, contract §9.11).
 *
 * §9.11's overview answers "totals and deltas vs the previous period". The one
 * arithmetic fact that decides whether the dashboard is readable is what a
 * **zero previous period** means: on a platform that is three weeks old, the
 * previous window is empty for almost every metric, and `(current - 0) / 0` is
 * `Infinity`. A dashboard that prints `Infinity %` — or `NaN %` — for
 * twenty-nine metrics is a dashboard nobody trusts, so the delta is `null`
 * there, and the client renders "no comparison" rather than a number it would
 * have to special-case itself.
 *
 * ## Contract expected of the implementation
 *
 * ```
 * @/server/analytics/platform-delta
 *   interface PeriodComparison {
 *     current: number;
 *     previous: number;
 *     deltaPercent: number | null;
 *   }
 *   periodOverPeriodDelta(current: number, previous: number): number | null
 *   comparePeriods(current: number, previous: number): PeriodComparison
 * ```
 *
 * - `periodOverPeriodDelta` is `((current - previous) / previous) * 100`,
 *   rounded to **one decimal place**, and `null` when `previous` is `0`
 *   (`null`, never `Infinity`, never `NaN` — including when `current` is also
 *   `0`, because `0 / 0` is equally unreadable).
 * - A fall is negative: `1` against `3` is `-66.7`, not `66.7`.
 * - `comparePeriods` echoes both operands beside the delta, because the
 *   overview serves `{current, previous, deltaPercent}` per metric and the
 *   client shows the raw counts next to the percentage.
 *
 * ## Assumptions
 *
 * - A1 — the previous window is the **same length** as the requested one and
 *   ends the day before it starts; the arithmetic here is per metric and does
 *   not care about the window, so only the zero rule is pinned.
 * - A2 — one decimal place, `Math.round` half-up on the magnitude as JS
 *   defines it. Metric counts are integers, so only the *percentage* is
 *   fractional; two decimals would imply a precision the daily rollup does not
 *   have.
 */

describe("U1 — a zero previous period has no delta", () => {
  it("answers null when the previous period is zero and the current period moved", () => {
    expect(periodOverPeriodDelta(5, 0)).toBeNull();
  });

  it("answers null when both periods are zero, never NaN", () => {
    expect(periodOverPeriodDelta(0, 0)).toBeNull();
  });

  it("carries the null delta through the served comparison without inventing a number", () => {
    expect(comparePeriods(5, 0)).toEqual({ current: 5, previous: 0, deltaPercent: null });
  });
});

describe("U1 — a non-zero previous period answers a signed percentage", () => {
  it("answers 0 when the metric did not move", () => {
    expect(periodOverPeriodDelta(100, 100)).toBe(0);
  });

  it("answers a rise as a positive percentage", () => {
    expect(periodOverPeriodDelta(120, 100)).toBe(20);
  });

  it("answers a doubling as 100", () => {
    expect(periodOverPeriodDelta(2, 1)).toBe(100);
  });

  it("answers a fifty-percent rise as 50", () => {
    expect(periodOverPeriodDelta(150, 100)).toBe(50);
  });

  it("answers a fall as a negative percentage", () => {
    expect(periodOverPeriodDelta(1, 3)).toBe(-66.7);
  });

  it("answers a total fall to zero as -100", () => {
    expect(periodOverPeriodDelta(0, 5)).toBe(-100);
  });

  it("answers an exact half percentage without inflating its precision", () => {
    expect(periodOverPeriodDelta(1, 8)).toBe(-87.5);
  });

  it("rounds to one decimal place", () => {
    expect(periodOverPeriodDelta(5, 1000)).toBe(-99.5);
  });

  it("returns a comparison that repeats the two operands it was given", () => {
    expect(comparePeriods(120, 100)).toEqual({
      current: 120,
      previous: 100,
      deltaPercent: 20,
    });
  });

  it("returns a comparison whose three keys are exactly current, previous and deltaPercent", () => {
    expect(Object.keys(comparePeriods(7, 5)).sort()).toEqual([
      "current",
      "deltaPercent",
      "previous",
    ]);
  });
});
