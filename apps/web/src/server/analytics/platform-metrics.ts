import type { FieldError } from "@openpic/contracts";

import { appError } from "@/server/http/errors";

/**
 * The platform analytics vocabulary (OP-152, contract §9.11, schema §20.1).
 *
 * One closed list of twenty-nine **additive** counters shared by the rollup,
 * the overview and the series: every one is a count or an amount in integer
 * minor units, so reducing a window is always a sum, and the overview total for
 * a metric always equals the sum of that metric's own series (ADR-1023 §D1).
 *
 * MRR is deliberately absent: it is a snapshot of the current state, not a
 * daily series, and it is served in the overview's `revenue` block (ADR-1023
 * §D5).
 */

/** The twenty-nine additive platform metrics, in schema order. */
export const PLATFORM_ANALYTICS_METRICS = [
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

/** One metric name from {@link PLATFORM_ANALYTICS_METRICS}. */
export type PlatformMetric = (typeof PLATFORM_ANALYTICS_METRICS)[number];

/** The caveat every platform read carries while today's rollup is still pending. */
export const PLATFORM_ANALYTICS_NOTE = "Rolled up nightly. Today's figures are partial.";

/** The metric counters for one stored day, keyed by name. */
export type PlatformMetricCounts = Record<PlatformMetric, number>;

/**
 * The own names of the twenty-nine metrics, as a `Set`, so `"constructor"`,
 * `"__proto__"` and `"toString"` are ordinary refused strings rather than
 * prototype members (ADR-1023 §D1).
 */
const METRIC_NAMES: ReadonlySet<string> = new Set(PLATFORM_ANALYTICS_METRICS);

/**
 * Whether a raw value is one of the twenty-nine platform metrics.
 *
 * @param value - The raw query value.
 * @returns True when the value names a metric.
 */
export function isPlatformMetric(value: string): value is PlatformMetric {
  return METRIC_NAMES.has(value);
}

/**
 * Decode the required `metric` query parameter.
 *
 * @param value - The raw `metric` value, `null` when the parameter is absent.
 * @returns The validated metric.
 * @throws An `AppError` with code `validation_failed` (`422`) naming `metric`
 *   for an absent, blank or unknown value.
 */
export function parsePlatformMetric(value: string | null): PlatformMetric {
  if (value === null || !isPlatformMetric(value)) {
    const field: FieldError = {
      path: "metric",
      code: "invalid",
      message: `Must be one of the platform metrics: ${PLATFORM_ANALYTICS_METRICS.join(", ")}.`,
    };
    throw appError("validation_failed", { details: { fields: [field] } });
  }
  return value;
}

/** Which stored day a platform read produced. */
export interface PlatformMetricDay {
  /** The stored `YYYY-MM-DD` day key. */
  readonly dateKey: string;
  /** When the rollup last wrote this day, or `null` when the row carries none. */
  readonly computedAt: Date | null;
  /** The day's counters, every one of the twenty-nine present. */
  readonly counts: PlatformMetricCounts;
}

/** A stored metrics block, as far as these reads care. */
type StoredBlock = Record<string, unknown> | undefined;

/** The non-negative whole number a stored value holds, or zero. */
function toCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * Project a stored row onto the twenty-nine counters.
 *
 * The platform vocabulary rides on the row in `platformMetrics` (the rollup
 * writes it there so OP-139's twelve-key `metrics` block keeps its exact shape)
 * and a seeded or imported row may carry the counters directly in `metrics`, so
 * both are read and `platformMetrics` wins where a row carries both.
 *
 * @param metrics - The row's `metrics` block, when it carries one.
 * @param platformMetrics - The row's `platformMetrics` block, when it carries one.
 * @returns The counters, with every absent metric at zero.
 */
export function toPlatformMetricCounts(
  metrics: StoredBlock,
  platformMetrics: StoredBlock
): PlatformMetricCounts {
  const stored = new Map<string, number>();
  // `Object.entries` walks own keys only, so a prototype member can never be
  // read as a metric.
  for (const block of [metrics, platformMetrics]) {
    for (const [key, value] of Object.entries(block ?? {})) {
      if (isPlatformMetric(key)) {
        stored.set(key, toCount(value));
      }
    }
  }
  return Object.fromEntries(
    PLATFORM_ANALYTICS_METRICS.map((metric) => [metric, stored.get(metric) ?? 0])
  ) as PlatformMetricCounts;
}
