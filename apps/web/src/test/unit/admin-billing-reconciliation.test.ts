import { describe, expect, it } from "vitest";

import { reconciliationDiff } from "@/server/admin/billing-reconciliation";

/**
 * U2 — the reconciliation diff (OP-149 §7, contract §9.7; schema §14.3).
 *
 * `GET /admin/billing/reconciliation?from=&to=` is the operator's read of *"our
 * state vs. provider state; mismatches emit `admin.billing.manual_review`"*
 * (§9.7). The pure decision at its centre is one comparison per subscription
 * row: the §14.3 pair we store (`status` + `mandateStatus`) against the pair the
 * provider's `fetchStatus` reports for the same ref.
 *
 * The two axes are **not** interchangeable, which is the whole reason this
 * function is pinned separately from the route:
 *
 *   - a **`status`** divergence is the money-and-access fact — the operator must
 *     look (`admin.billing.manual_review`), because the provider moved the
 *     subscription and our row did not follow;
 *   - a **`mandateStatus`**-only divergence is the resolvable class the shipped
 *     `billing-reconcile` cron already auto-applies and stays silent about
 *     (`billing-reconcile.ts`: *"A mandate-only drift (same `status`, different
 *     `mandateStatus`) stays resolvable and silent"*). The admin view reports it
 *     so the operator can see it, but it is not a page.
 *
 * ## Contract expected of the implementation
 *
 * `@/server/admin/billing-reconciliation` exports:
 *
 * ```ts
 * interface ReconciliationSide {
 *   readonly status: string;                 // §14.3 subscriptions.status
 *   readonly mandateStatus: string | null;   // §14.3 subscriptions.mandateStatus
 * }
 *
 * interface ReconciliationDiff {
 *   readonly fields: readonly ("status" | "mandateStatus")[]; // sorted, [] = match
 *   readonly needsManualReview: boolean;                      // a status divergence
 * }
 *
 * function reconciliationDiff(
 *   ours: ReconciliationSide,
 *   provider: ReconciliationSide
 * ): ReconciliationDiff
 * ```
 *
 * `fields` is empty for a match and names **every** diverging axis in ascending
 * order otherwise. `needsManualReview` is `true` exactly when `fields` carries
 * `"status"`.
 *
 * ## Assumption recorded in the ADR
 *
 * A field that is `null` on one side and a value on the other is a divergence,
 * not a match: `null` means "our row records no mandate" (§14.3 allows `null`),
 * so a provider that reports `active` is reporting something we do not hold.
 * Nothing here compares plan or amount — §9.7 scopes the read to "our state vs.
 * provider state", and `fetchStatus` answers only the §14.3 pair.
 */

/** One side's §14.3 pair. */
interface Side {
  readonly status: string;
  readonly mandateStatus: string | null;
}

/** Our stored side: an `active` row with a live mandate. */
const OURS: Side = { status: "active", mandateStatus: "active" };

describe("reconciliationDiff — the two axes are independent", () => {
  it("U2: an identical pair is a match with no manual review", () => {
    // Act
    const diff = reconciliationDiff(OURS, { status: "active", mandateStatus: "active" });

    // Assert
    expect(diff).toEqual({ fields: [], needsManualReview: false });
  });

  it("U2: a status divergence names status and needs manual review", () => {
    // Act — the provider cancelled a subscription we still hold as active. The
    // mandate axis is held equal on purpose: this case isolates the status axis,
    // and the both-axes case below is the one that pins the pair.
    const diff = reconciliationDiff(OURS, { status: "cancelled", mandateStatus: "active" });

    // Assert
    expect(diff).toEqual({ fields: ["status"], needsManualReview: true });
  });

  it("U2: a mandate-only divergence is reported but is not a manual review", () => {
    // Act — the shipped cron's resolvable class: same status, paused mandate.
    const diff = reconciliationDiff(OURS, { status: "active", mandateStatus: "paused" });

    // Assert
    expect(diff).toEqual({ fields: ["mandateStatus"], needsManualReview: false });
  });

  it("U2: both axes diverging names both, ascending, and needs manual review", () => {
    // Act
    const diff = reconciliationDiff(OURS, { status: "past_due", mandateStatus: "paused" });

    // Assert
    expect(diff).toEqual({ fields: ["mandateStatus", "status"], needsManualReview: true });
  });

  it("U2: a status divergence is symmetric — our row being ahead is still a mismatch", () => {
    // Act — we activated, the provider has not seen it yet. The mandate axis is
    // held equal so the case isolates the status axis.
    const diff = reconciliationDiff(
      { status: "active", mandateStatus: "active" },
      { status: "incomplete", mandateStatus: "active" }
    );

    // Assert
    expect(diff).toEqual({ fields: ["status"], needsManualReview: true });
  });

  it("U2: a null mandate on our side against a provider value is a divergence", () => {
    // Act
    const diff = reconciliationDiff(
      { status: "active", mandateStatus: null },
      { status: "active", mandateStatus: "active" }
    );

    // Assert
    expect(diff).toEqual({ fields: ["mandateStatus"], needsManualReview: false });
  });

  it("U2: two null mandates with equal status is a match", () => {
    // Act
    const diff = reconciliationDiff(
      { status: "active", mandateStatus: null },
      { status: "active", mandateStatus: null }
    );

    // Assert
    expect(diff).toEqual({ fields: [], needsManualReview: false });
  });

  it("U2: a downgraded-vs-past_due pair on a downgraded row is a status mismatch", () => {
    // Act
    const diff = reconciliationDiff(
      { status: "downgraded", mandateStatus: "revoked" },
      { status: "past_due", mandateStatus: "revoked" }
    );

    // Assert
    expect(diff).toEqual({ fields: ["status"], needsManualReview: true });
  });
});
