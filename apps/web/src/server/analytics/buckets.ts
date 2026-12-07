import type { FieldError } from "@openpic/contracts";

import { appError } from "@/server/http/errors";

/**
 * Day → week/month re-bucketing on the rollup's own calendar (OP-152, contract
 * §9.11; ADR-1023 §D3).
 *
 * `analyticsDaily` stores one row per **Asia/Kolkata** calendar day, so the
 * series must re-bucket on that calendar: an IST week starts on Monday and an
 * IST month starts on the 1st, and neither is a UTC boundary —
 * `2025-12-31T18:30:00Z` is already `2026-01-01` in Kolkata.
 */

/** The granularities the series serves. */
export const ANALYTICS_GRANULARITIES = ["day", "week", "month"] as const;

/** One granularity of {@link ANALYTICS_GRANULARITIES}. */
export type AnalyticsGranularity = (typeof ANALYTICS_GRANULARITIES)[number];

/** The zone the rollup buckets days in (contract §10.2), reused by the series. */
export const ANALYTICS_BUCKET_TIME_ZONE = "Asia/Kolkata";

/** One series point: a day key or a bucket key, and its value. */
export interface MetricDayPoint {
  /** The stored day key (`day`) or the bucket key (`week`, `month`). */
  readonly dateKey: string;
  /** The metric's value for that day or bucket. */
  readonly value: number;
}

/** Milliseconds in one calendar day. */
const MS_PER_DAY = 86_400_000;

/** Whether a raw value is one of the served granularities. */
function isGranularity(value: string): value is AnalyticsGranularity {
  return (ANALYTICS_GRANULARITIES as readonly string[]).includes(value);
}

/**
 * Decode the `granularity` query parameter.
 *
 * @param value - The raw value, `null` when the parameter is absent.
 * @returns The granularity, `"day"` for an absent or blank value.
 * @throws An `AppError` with code `validation_failed` (`422`) naming
 *   `granularity` for an unknown value; an upper-cased value is not coerced.
 */
export function parseAnalyticsGranularity(value: string | null): AnalyticsGranularity {
  if (value === null || value === "") {
    return "day";
  }
  if (!isGranularity(value)) {
    const field: FieldError = {
      path: "granularity",
      code: "invalid",
      message: `Must be one of: ${ANALYTICS_GRANULARITIES.join(", ")}.`,
    };
    throw appError("validation_failed", { details: { fields: [field] } });
  }
  return value;
}

/**
 * The bucket a stored day key belongs to.
 *
 * @param dateKey - The stored `YYYY-MM-DD` key.
 * @param granularity - The wanted granularity.
 * @returns The day itself, `YYYY-MM`, or the Monday that opened its ISO week.
 */
export function bucketKeyForDateKey(dateKey: string, granularity: AnalyticsGranularity): string {
  if (granularity === "day") {
    return dateKey;
  }
  if (granularity === "month") {
    return dateKey.slice(0, 7);
  }
  // The key is a civil date, so the weekday is read on a UTC instant built from
  // its own parts: no zone offset can shift it into a neighbouring day.
  const day = new Date(`${dateKey}T00:00:00.000Z`);
  const mondayOffset = (day.getUTCDay() + 6) % 7;
  return new Date(day.getTime() - mondayOffset * MS_PER_DAY).toISOString().slice(0, 10);
}

/**
 * The bucket an instant belongs to, read on the Kolkata wall clock first.
 *
 * @param instant - The instant to bucket (never mutated).
 * @param granularity - The wanted granularity.
 * @returns The IST day, ISO week's Monday, or `YYYY-MM`.
 */
export function bucketKeyForInstant(instant: Date, granularity: AnalyticsGranularity): string {
  const istDayKey = new Intl.DateTimeFormat("en-CA", {
    timeZone: ANALYTICS_BUCKET_TIME_ZONE,
  }).format(instant);
  return bucketKeyForDateKey(istDayKey, granularity);
}

/**
 * Sum a window's stored days into buckets.
 *
 * Every platform metric is additive, so a bucket is a sum and never an average;
 * a day with no stored row never appears, because no bucket is materialised
 * without a day behind it (ADR-0640 §A9).
 *
 * @param points - The stored days, in any order.
 * @param granularity - The wanted granularity.
 * @returns The buckets, ascending by key; the input is not mutated.
 */
export function rebucketSeries(
  points: readonly MetricDayPoint[],
  granularity: AnalyticsGranularity
): MetricDayPoint[] {
  const buckets = new Map<string, number>();
  for (const point of points) {
    const key = bucketKeyForDateKey(point.dateKey, granularity);
    buckets.set(key, (buckets.get(key) ?? 0) + point.value);
  }
  return [...buckets.keys()]
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
    .map((key) => ({ dateKey: key, value: buckets.get(key) ?? 0 }));
}
