import { ObjectId } from "mongodb";

/**
 * Stored `subscriptions` row fixture (OP-149, schema §14.3).
 *
 * The admin billing-ops specs seed rows the way the mint paths store them, so a
 * case states only the field under test and every other §14.3 field is present
 * in its documented shape. Deliberately **not parsed**: the boundary rows the
 * specs need (a `past_due` row with an elapsed grace, an `incomplete` row with
 * no provider ref) are exactly the failed states a `buildX` parser would refuse.
 *
 * Two facts this factory fixes, both of which have cost a round before:
 *
 *   - `tenantId` is the **string** hex workspace id. Subscription rows are
 *     tenant-scoped on the string (`server/services/subscriptions/view.ts`), and
 *     a row seeded with an `ObjectId` is invisible to every scoped read.
 *   - the baseline is a live, paid-up `active` row on a plan whose price is
 *     `starter-monthly-inr`, so a dunning, credit or reconciliation case opts
 *     into its own state by overriding one field.
 */

/** The stored fields of a `subscriptions` row (schema §14.3). */
export interface SubscriptionRowFixture {
  readonly _id: ObjectId;
  readonly tenantId: string;
  readonly subscribedPlanKey: string;
  readonly subscribedPlanVersion: number;
  readonly activePlanKey: string;
  readonly status: string;
  readonly priceKey: string;
  readonly currency: string;
  readonly paymentMethodKind: string;
  readonly mandateStatus: string | null;
  readonly billingCycle: string;
  readonly currentPeriodStart: Date;
  readonly currentPeriodEnd: Date;
  readonly nextChargeAt: Date;
  readonly gracePeriodEndsAt: Date | null;
  readonly pendingDueMinor: number;
  readonly dunning: {
    readonly attemptCount: number;
    readonly lastAttemptAt: Date | null;
    readonly remindersSent: readonly string[];
    readonly nextReminderAt: Date | null;
  };
  readonly cancelAt: Date | null;
  readonly cancelledAt: Date | null;
  readonly cancelReason: string | null;
  readonly scheduledChange: Record<string, unknown> | null;
  readonly previousSubscriptionId: ObjectId | null;
  readonly statusHistory: ReadonlyArray<Record<string, unknown>>;
  readonly externalRefs: ReadonlyArray<Record<string, unknown>>;
  readonly checkout: Record<string, unknown> | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/** The instant the baseline row was last written. */
const STORED_AT = new Date("2026-12-01T09:00:00.000Z");

/**
 * Build a stored subscription row.
 *
 * @param overrides - Fields to replace on the baseline.
 * @returns A schema-shaped row, safe to `insertOne` unchanged.
 */
export function makeSubscriptionRow(
  overrides: Partial<SubscriptionRowFixture> = {}
): SubscriptionRowFixture {
  return {
    _id: new ObjectId(),
    tenantId: new ObjectId().toHexString(),
    subscribedPlanKey: "starter",
    subscribedPlanVersion: 1,
    activePlanKey: "starter",
    status: "active",
    priceKey: "starter-monthly-inr",
    currency: "INR",
    paymentMethodKind: "mandate_upi",
    mandateStatus: "active",
    billingCycle: "monthly",
    currentPeriodStart: new Date("2026-12-01T00:00:00.000Z"),
    currentPeriodEnd: new Date("2026-12-31T00:00:00.000Z"),
    nextChargeAt: new Date("2026-12-31T00:00:00.000Z"),
    gracePeriodEndsAt: null,
    pendingDueMinor: 0,
    dunning: { attemptCount: 0, lastAttemptAt: null, remindersSent: [], nextReminderAt: null },
    cancelAt: null,
    cancelledAt: null,
    cancelReason: null,
    scheduledChange: null,
    previousSubscriptionId: null,
    statusHistory: [],
    externalRefs: [],
    checkout: null,
    createdAt: STORED_AT,
    updatedAt: STORED_AT,
    ...overrides,
  };
}

/**
 * Build the tagged provider ref a Cashfree subscription row carries (§11.1).
 *
 * The `env` is part of the identity: a sandbox event or status fetch can never
 * address a production row, so the specs always state it.
 *
 * @param id - The vendor subscription id.
 * @param env - The provider environment; defaults to `sandbox`.
 * @returns The `externalRefs` entry.
 */
export function makeSubscriptionRef(
  id: string,
  env: "sandbox" | "production" = "sandbox"
): Record<string, unknown> {
  return { provider: "cashfree", env, kind: "subscription", id };
}
