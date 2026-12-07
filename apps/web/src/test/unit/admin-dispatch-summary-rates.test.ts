import { describe, expect, it } from "vitest";

import { dispatchSummaryRates, type DispatchCounts } from "@/server/admin/dispatch-forensics";

/**
 * U1 — the dispatch summary rate calculator (OP-147 §1, contract §9.5).
 *
 * `GET /admin/notification-dispatches/summary` answers
 * *"sent/delivered/bounce/skip rates"* per group. The counting half is a Mongo
 * `$group`; the arithmetic half is this pure function, and it is the only place
 * the meaning of a rate is written down. Two decisions are pinned here because
 * the endpoint is otherwise silent about them:
 *
 *   - **The denominator is every row in the bucket**, skips and failures
 *     included. A skip is a routing decision the ledger recorded, so a "sent
 *     rate" that divided by sends would always read `1.0` and answer nothing.
 *   - **A rate is rounded half-up to four decimals.** `2/3` is `0.6667`, not
 *     `0.666` and not `0.67`: the admin console compares rates across days, so
 *     a fixed precision is what makes two rows comparable at all.
 *
 * ## Contract expected of the implementation
 *
 * `@/server/admin/dispatch-forensics` exports:
 *
 * ```ts
 * type DispatchStatus =
 *   | "queued" | "sent" | "delivered" | "failed" | "skipped" | "bounced" | "deferred";
 * interface DispatchCounts { queued; sent; delivered; failed; skipped; bounced; deferred: number }
 * interface DispatchRates { sent; delivered; bounce; skip: number }
 * function dispatchSummaryRates(counts: Readonly<DispatchCounts>): DispatchRates;
 * ```
 *
 * `deferred` is the seventh count (ADR-1012): the ledger writes it on the
 * quiet-hours path with an `until`, and it is an attempt **not yet made**, so it
 * belongs in the denominator and never in a numerator.
 *
 * `bounce` is named for the rate and reads the `bounced` count, while `skip`
 * reads the `skipped` count — the two labels the contract itself uses
 * ("sent/delivered/bounce/skip rates").
 */

/**
 * A full counts row, with the status under test overridden.
 *
 * @param overrides - The status counts the case seeds.
 * @returns A `DispatchCounts` with every other status at zero.
 */
function counts(overrides: Partial<DispatchCounts> = {}): DispatchCounts {
  return {
    queued: 0,
    sent: 0,
    delivered: 0,
    failed: 0,
    skipped: 0,
    bounced: 0,
    deferred: 0,
    ...overrides,
  };
}

describe("the dispatch summary rate calculator (§9.5)", () => {
  it("divides the sent, delivered, bounced and skipped counts by the bucket total", () => {
    const rates = dispatchSummaryRates(counts({ sent: 6, delivered: 2, bounced: 1, skipped: 1 }));

    expect(rates).toEqual({ sent: 0.6, delivered: 0.2, bounce: 0.1, skip: 0.1 });
  });

  it("counts failed and queued rows in the denominator, so a rate is a share of every attempt", () => {
    const rates = dispatchSummaryRates(counts({ sent: 5, failed: 4, queued: 1 }));

    expect(rates).toEqual({ sent: 0.5, delivered: 0, bounce: 0, skip: 0 });
  });

  it("counts a deferred row in the denominator like queued and failed", () => {
    const rates = dispatchSummaryRates(counts({ sent: 6, deferred: 4 }));

    // 6 of 10, not 6 of 6: a deferred row is an attempt whose window has not
    // opened yet, so a rate that dropped it would overstate delivery.
    expect(rates).toEqual({ sent: 0.6, delivered: 0, bounce: 0, skip: 0 });
  });

  it("never counts a deferred row as a send", () => {
    const rates = dispatchSummaryRates(counts({ deferred: 3 }));

    expect(rates).toEqual({ sent: 0, delivered: 0, bounce: 0, skip: 0 });
  });

  it("never counts a skipped row as sent", () => {
    const rates = dispatchSummaryRates(counts({ skipped: 9, sent: 1 }));

    expect(rates.sent).toBe(0.1);
    expect(rates.skip).toBe(0.9);
  });

  it("rounds a repeating fraction half-up at the fourth decimal", () => {
    const thirds = dispatchSummaryRates(counts({ sent: 2, skipped: 1 }));

    expect(thirds).toEqual({ sent: 0.6667, delivered: 0, bounce: 0, skip: 0.3333 });
  });

  it("answers zero for every rate when the bucket holds no dispatch at all", () => {
    expect(dispatchSummaryRates(counts())).toEqual({
      sent: 0,
      delivered: 0,
      bounce: 0,
      skip: 0,
    });
  });
});
