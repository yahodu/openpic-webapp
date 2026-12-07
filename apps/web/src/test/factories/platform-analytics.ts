/**
 * Platform analytics fixtures (OP-152, contract §9.11, schema §20.1).
 *
 * The admin dashboard's three reads (`overview`, `series`, `top-tenants`) and
 * the rollup extension all speak one vocabulary: the **platform metrics** an
 * `analyticsDaily` row carries for the `platform` scope (schema §20.1's
 * `scope: {kind: "platform", id: null}` arm). Every spec seeds the same row
 * shape rather than re-typing a twenty-nine-field `metrics` block.
 *
 * `PLATFORM_METRIC_KEYS` is the canonical list on the test side. It is
 * **compared against** the implementation's own enum by
 * `admin-analytics-metric-param.test.ts`, so a key that drifted on either side
 * reds instead of silently seeding a metric nobody serves.
 *
 * Nothing here imports the modules the RED spec expects to exist: the fixture
 * is built from plain objects, so a missing production module cannot mask an
 * assertion failure behind a module-resolution error.
 */

/**
 * The additive platform metrics, in schema order.
 *
 * Additive is the property that makes the whole lane work: the overview sums a
 * window's days, the series sums a bucket's days, and `top-tenants` sums a
 * tenant's days — so every one of these is a count or an amount in **integer
 * minor units**, never an average or a percentile.
 */
export const PLATFORM_METRIC_KEYS = [
  "usersSignUps",
  "usersCompleted",
  "usersAttendeeOnly",
  "usersActive",
  "tenantsNew",
  "eventsCreated",
  "eventsWentLive",
  "eventsEnded",
  "imagesUploaded",
  "imagesProcessed",
  "imagesFailed",
  "selfiesSubmitted",
  "selfiesMatched",
  "selfiesNoMatch",
  "matchesCreated",
  "notificationsSentInApp",
  "notificationsSentEmail",
  "notificationsSentSms",
  "notificationsSentWhatsapp",
  "notificationsDeliveredInApp",
  "notificationsDeliveredEmail",
  "notificationsDeliveredSms",
  "notificationsDeliveredWhatsapp",
  "notificationsBouncedInApp",
  "notificationsBouncedEmail",
  "notificationsBouncedSms",
  "notificationsBouncedWhatsapp",
  "revenueCollectedMinor",
  "revenueRefundedMinor",
] as const;

/**
 * Build a `metrics` block with every platform metric at zero.
 *
 * @param overrides - The counters the calling spec asserts.
 * @returns A complete metrics block, ready for an `analyticsDaily` row.
 */
export function makePlatformMetrics(
  overrides: Readonly<Record<string, number>> = {}
): Record<string, number> {
  const zeroed = Object.fromEntries(PLATFORM_METRIC_KEYS.map((key) => [key, 0]));
  return { ...zeroed, ...overrides };
}

/** The `scope` half of an `analyticsDaily` row (schema §20.1). */
export interface PlatformDailyScope {
  /** Which aggregate the row belongs to: the platform, or one tenant. */
  readonly kind: "platform" | "tenant";
  /** The tenant id for a tenant row, `null` for the platform row. */
  readonly id: unknown;
}

/** The stored `analyticsDaily` row shape the admin reads serve (schema §20.1). */
export interface PlatformDailyRow {
  readonly scope: PlatformDailyScope;
  readonly dateKey: string;
  readonly metrics: Record<string, number>;
  readonly computedAt: Date;
}

/** The platform scope every seeded daily row defaults to. */
export const PLATFORM_SCOPE: PlatformDailyScope = { kind: "platform", id: null };

/**
 * Build a stored `analyticsDaily` row for the platform (or one tenant).
 *
 * @param input - The day key, the metrics to override and the scope.
 * @returns A schema §20.1 document, ready for `insertOne`.
 */
export function makePlatformDailyRow(input: {
  readonly dateKey: string;
  readonly metrics?: Readonly<Record<string, number>>;
  readonly scope?: PlatformDailyScope;
  readonly computedAt?: Date;
}): PlatformDailyRow {
  return {
    scope: input.scope ?? PLATFORM_SCOPE,
    dateKey: input.dateKey,
    metrics: makePlatformMetrics(input.metrics ?? {}),
    computedAt: input.computedAt ?? new Date("2026-09-26T02:00:00.000Z"),
  };
}

/**
 * The stored `subscriptions` facts MRR is computed from (schema §14.3).
 *
 * `amountMinor` is the **sold** price's amount, denormalised onto the row: the
 * read path is allowed to touch `analyticsDaily` and `subscriptions` only, so
 * the amount cannot be resolved from `plans` at request time.
 */
export interface SubscriptionRevenueRow {
  readonly tenantId: string;
  readonly status: string;
  readonly billingCycle: string;
  readonly amountMinor: number;
  readonly currency?: string;
}

/**
 * Build a stored `subscriptions` row, with the fields MRR and the cohort
 * distributions read.
 *
 * @param input - The tenant id, the lifecycle status, the cycle and the amount.
 * @returns A §14.3-shaped document, ready for `insertOne`.
 */
export function makeSubscriptionRevenueRow(input: SubscriptionRevenueRow): Record<string, unknown> {
  return {
    tenantId: input.tenantId,
    subscribedPlanKey: "professional",
    subscribedPlanVersion: 1,
    activePlanKey: input.status === "downgraded" ? "free" : "professional",
    status: input.status,
    priceKey: `professional-${input.billingCycle}-inr`,
    currency: input.currency ?? "INR",
    billingCycle: input.billingCycle,
    amountMinor: input.amountMinor,
    paymentMethodKind: "mandate_upi",
    mandateStatus: "active",
    currentPeriodStart: new Date("2026-01-01T00:00:00.000Z"),
    currentPeriodEnd: new Date("2026-02-01T00:00:00.000Z"),
    nextChargeAt: new Date("2026-02-01T00:00:00.000Z"),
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
  };
}
