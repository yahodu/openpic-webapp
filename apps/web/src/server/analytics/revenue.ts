/**
 * Monthly recurring revenue from the subscription rows (OP-152, contract §9.11;
 * ADR-1023 §D5).
 *
 * MRR is the one figure on the platform dashboard that is not a rollup: it is a
 * snapshot of what is being paid right now, so it is computed from
 * `subscriptions` alone. `amountMinor` is the **sold** price's amount,
 * denormalised onto the row at mint, because the read path may not join `plans`.
 */

/** The `subscriptions` fields MRR reads (§14.3). */
export interface SubscriptionRevenueFact {
  /** The lifecycle status. */
  readonly status: string;
  /** The sold price's billing cycle. */
  readonly billingCycle: string;
  /** The sold price's amount, in integer minor units. */
  readonly amountMinor: number;
}

/** The twelfth of a year, as one divisor. */
const MONTHS_PER_YEAR = 12;

/**
 * Sum the recurring revenue of the active subscriptions.
 *
 * Only `status: "active"` contributes: `past_due` still owes money but is
 * reported as its own cohort, `downgraded` is on the free tier, `cancelled` and
 * `expired` are terminal and `incomplete` never charged. A yearly price is
 * divided by twelve **per row**, so the total is reconcilable against the
 * invoice list; a cycle that is neither monthly nor yearly contributes `0`
 * rather than an invented conversion.
 *
 * @param rows - The stored subscription rows.
 * @returns The MRR in integer minor units.
 */
export function monthlyRecurringRevenueMinor(rows: readonly SubscriptionRevenueFact[]): number {
  return rows.reduce((total, row) => {
    if (row.status !== "active") {
      return total;
    }
    if (row.billingCycle === "monthly") {
      return total + row.amountMinor;
    }
    if (row.billingCycle === "yearly") {
      return total + Math.round(row.amountMinor / MONTHS_PER_YEAR);
    }
    return total;
  }, 0);
}
