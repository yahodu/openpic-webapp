/**
 * The reconciliation diff (OP-149 §7, contract §9.7; schema §14.3).
 *
 * One comparison per subscription row: the §14.3 pair we store (`status` +
 * `mandateStatus`) against the pair the provider's `fetchStatus` reports. The
 * two axes are independent, and the difference decides whether an operator is
 * paged:
 *
 *  - a `status` divergence is the money-and-access fact, so it needs
 *    `admin.billing.manual_review`;
 *  - a `mandateStatus`-only divergence is the class the shipped
 *    `billing-reconcile` cron already auto-applies silently, so the admin view
 *    reports it without paging.
 */

/** One side's §14.3 pair. */
export interface ReconciliationSide {
  readonly status: string;
  readonly mandateStatus: string | null;
}

/** Which axes differ, and whether that means an operator must look. */
export interface ReconciliationDiff {
  /** The diverging axes, ascending; empty means a match. */
  readonly fields: readonly ("status" | "mandateStatus")[];
  /** `true` exactly when `status` diverges. */
  readonly needsManualReview: boolean;
}

/**
 * Compare our stored pair against the provider's.
 *
 * @param ours - The stored `{status, mandateStatus}` pair.
 * @param provider - The pair `fetchStatus` normalized.
 * @returns The diverging axes and whether they need manual review.
 */
export function reconciliationDiff(
  ours: ReconciliationSide,
  provider: ReconciliationSide
): ReconciliationDiff {
  const fields: ("status" | "mandateStatus")[] = [];
  if (ours.status !== provider.status) {
    fields.push("status");
  }
  if (ours.mandateStatus !== provider.mandateStatus) {
    fields.push("mandateStatus");
  }
  fields.sort();
  return { fields, needsManualReview: fields.includes("status") };
}
