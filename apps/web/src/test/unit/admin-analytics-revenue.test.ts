import { describe, expect, it } from "vitest";

import { monthlyRecurringRevenueMinor } from "@/server/analytics/revenue";

/**
 * Unit — MRR from active subscriptions (OP-152 U3, contract §9.11).
 *
 * MRR is the one figure on the admin dashboard that is **not** a rollup: it is
 * a snapshot of what is being paid right now, so it is computed from the
 * `subscriptions` rows themselves. Two facts have to be decided, and neither
 * is written down anywhere else yet:
 *
 *   1. **which rows count** — only `status: "active"`. A `past_due` row still
 *      owes money but is not recurring revenue until it pays (and it is served
 *      as its own cohort, so counting it twice would be worse than omitting
 *      it); `downgraded` is on the free tier by definition, `cancelled`/
 *      `expired` are terminal and `incomplete` never charged.
 *   2. **how a yearly price becomes a month** — `amountMinor / 12`, rounded
 *      **per row** with `Math.round`. Per row, not "sum the yearlies then
 *      divide once": the second reading makes MRR depend on which tenants
 *      happened to be sold yearly in the same month (`3 x 100 / 12` is `25`
 *      that way and `24` per row), which is not a number an operator can
 *      reconcile against the invoice list.
 *
 * ## Contract expected of the implementation
 *
 * ```
 * @/server/analytics/revenue
 *   interface SubscriptionRevenueFact {
 *     status: string;
 *     billingCycle: string;
 *     amountMinor: number;
 *   }
 *   monthlyRecurringRevenueMinor(rows: readonly SubscriptionRevenueFact[]): number
 * ```
 *
 * - `amountMinor` is the **sold** price's amount, already denormalised on the
 *   subscription row; the read path may not join `plans` (I5 of this card pins
 *   that only `analyticsDaily` and `subscriptions` are read).
 * - Only `status === "active"` contributes. Every other status contributes `0`
 *   and is never an error.
 * - `monthly` contributes `amountMinor`; `yearly` contributes
 *   `Math.round(amountMinor / 12)`; any other cycle contributes `0` (schema
 *   §14.1's `prices[].billingCycle` is `monthly | yearly`, so a third value is
 *   a data defect, and inventing a conversion for it would hide the defect in
 *   a number nobody can check).
 * - The answer is an integer (minor units): the total is the sum of integers.
 *
 * ## Assumptions
 *
 * - A1 — `past_due` is excluded from MRR and reported separately as the
 *   past-due cohort (§9.11's revenue block carries both).
 * - A2 — `Math.round` half-up on the magnitude as JS defines it; the pin below
 *   states the per-row rounding with a case where the two readings differ, so
 *   the choice cannot be "fixed" silently.
 */

describe("U3 — monthly subscriptions contribute their amount", () => {
  it("counts an active monthly subscription at its full amount", () => {
    expect(
      monthlyRecurringRevenueMinor([
        { status: "active", billingCycle: "monthly", amountMinor: 49_900 },
      ])
    ).toBe(49_900);
  });

  it("sums several active monthly subscriptions", () => {
    expect(
      monthlyRecurringRevenueMinor([
        { status: "active", billingCycle: "monthly", amountMinor: 49_900 },
        { status: "active", billingCycle: "monthly", amountMinor: 149_900 },
      ])
    ).toBe(199_800);
  });

  it("answers 0 for no subscriptions at all", () => {
    expect(monthlyRecurringRevenueMinor([])).toBe(0);
  });
});

describe("U3 — yearly subscriptions are divided by twelve", () => {
  it("divides a yearly amount by twelve and rounds the remainder away", () => {
    // 4 999 900 / 12 = 416 658.33…
    expect(
      monthlyRecurringRevenueMinor([
        { status: "active", billingCycle: "yearly", amountMinor: 4_999_900 },
      ])
    ).toBe(416_658);
  });

  it("leaves an evenly divisible yearly amount exact", () => {
    expect(
      monthlyRecurringRevenueMinor([
        { status: "active", billingCycle: "yearly", amountMinor: 1_200_000 },
      ])
    ).toBe(100_000);
  });

  it("rounds each yearly row before summing, not the sum of the yearlies", () => {
    const yearlyAtOneMinor = Array.from({ length: 3 }, () => ({
      status: "active",
      billingCycle: "yearly",
      amountMinor: 100,
    }));

    // Per row: round(100 / 12) = 8, three of them = 24.
    // Sum-then-divide would answer 25; the two readings differ by design.
    expect(monthlyRecurringRevenueMinor(yearlyAtOneMinor)).toBe(24);
  });

  it("mixes monthly and yearly rows in one total", () => {
    expect(
      monthlyRecurringRevenueMinor([
        { status: "active", billingCycle: "monthly", amountMinor: 49_900 },
        { status: "active", billingCycle: "yearly", amountMinor: 4_999_900 },
      ])
    ).toBe(466_558);
  });
});

describe("U3 — only active subscriptions are recurring revenue", () => {
  it.each([
    ["past_due", 4_999_900],
    ["downgraded", 49_900],
    ["cancelled", 49_900],
    ["expired", 49_900],
    ["incomplete", 49_900],
  ])("excludes a %s subscription", (status, amountMinor) => {
    expect(monthlyRecurringRevenueMinor([{ status, billingCycle: "monthly", amountMinor }])).toBe(
      0
    );
  });

  it("keeps counting the active rows beside an excluded one", () => {
    expect(
      monthlyRecurringRevenueMinor([
        { status: "active", billingCycle: "monthly", amountMinor: 49_900 },
        { status: "past_due", billingCycle: "monthly", amountMinor: 49_900 },
      ])
    ).toBe(49_900);
  });
});

describe("U3 — an unsellable billing cycle contributes nothing", () => {
  it("excludes a subscription whose cycle is neither monthly nor yearly", () => {
    expect(
      monthlyRecurringRevenueMinor([
        { status: "active", billingCycle: "weekly", amountMinor: 49_900 },
      ])
    ).toBe(0);
  });
});
