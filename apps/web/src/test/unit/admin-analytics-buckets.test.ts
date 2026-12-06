import { describe, expect, it } from "vitest";

import {
  ANALYTICS_BUCKET_TIME_ZONE,
  ANALYTICS_GRANULARITIES,
  bucketKeyForDateKey,
  bucketKeyForInstant,
  parseAnalyticsGranularity,
  rebucketSeries,
  type MetricDayPoint,
} from "@/server/analytics/buckets";
import { AppError } from "@/server/http/app-error";

/**
 * Unit — day → week/month re-bucketing in Asia/Kolkata (OP-152 U2, contract
 * §9.11).
 *
 * `analyticsDaily` stores one row per **IST** calendar day (the OP-139 rollup
 * buckets on `Asia/Kolkata`, contract §10.2). The series endpoint serves the same
 * stored days at `granularity=day|week|month`, so the re-bucketing must use the
 * same calendar the rollup wrote: an IST week starts on Monday and an IST month
 * starts on the 1st, and neither is a UTC boundary — `2025-12-31T18:30:00Z` is
 * already `2026-01-01` in Kolkata, so it belongs to January's bucket while the
 * same instant in UTC belongs to December's. Getting that wrong shifts a whole
 * day (and, on New Year's Eve, a whole month) into the previous bucket.
 *
 * ## Contract expected of the implementation
 *
 * ```
 * @/server/analytics/buckets
 *   type AnalyticsGranularity = "day" | "week" | "month"
 *   ANALYTICS_GRANULARITIES: readonly AnalyticsGranularity[]
 *   ANALYTICS_BUCKET_TIME_ZONE: "Asia/Kolkata"
 *   interface MetricDayPoint { dateKey: string; value: number }
 *   parseAnalyticsGranularity(value: string | null): AnalyticsGranularity
 *   bucketKeyForDateKey(dateKey: string, granularity: AnalyticsGranularity): string
 *   bucketKeyForInstant(instant: Date, granularity: AnalyticsGranularity): string
 *   rebucketSeries(points: readonly MetricDayPoint[], granularity: AnalyticsGranularity): MetricDayPoint[]
 * ```
 *
 * - `day` keeps the stored key; `month` is `YYYY-MM`; `week` is the
 *   **Monday** of that IST week, as a `YYYY-MM-DD` key, so every bucket key is
 *   itself a valid `dateKeySchema` value.
 * - `bucketKeyForInstant` reads the instant's wall clock in
 *   {@link ANALYTICS_BUCKET_TIME_ZONE} first, then buckets that day.
 * - `rebucketSeries` **sums** `value` per bucket and returns buckets in
 *   ascending key order. Every platform metric is additive (a count or an
 *   amount in minor units), so a bucket is a sum and never an average.
 * - `parseAnalyticsGranularity` defaults an **absent** (`null`) or blank value
 *   to `"day"` and refuses anything else with `422 validation_failed` naming
 *   the `granularity` parameter.
 *
 * ## Assumptions
 *
 * - A1 — weeks start on Monday, the ISO-8601 civil week India uses. `Intl`'s
 *   `weekInfo` is not used: the week start is a product decision, not a locale
 *   lookup, and pinning it here keeps the answer stable across ICU versions.
 * - A2 — a month bucket key is `YYYY-MM`, not the month's first day: the
 *   series' `dateKey` is a string label the client formats, and `2026-01` is
 *   unambiguous about which bucket it is.
 * - A3 — a blank `granularity=` is treated as absent, the convention every
 *   other admin query parameter in this repo follows.
 */

/** The `details.fields[].path` values of a thrown validation refusal. */
function fieldPaths(error: unknown): string[] {
  if (!(error instanceof AppError)) {
    throw new Error(
      `expected an AppError, received ${error === null ? "null" : typeof error}: ${String(error)}`
    );
  }
  const fields = error.details?.fields;
  if (!Array.isArray(fields)) {
    return [];
  }
  return fields.map((entry: unknown): string => {
    if (entry !== null && typeof entry === "object" && "path" in entry) {
      const path: unknown = entry.path;
      return typeof path === "string" ? path : "";
    }
    return "";
  });
}

describe("U2 — the bucket calendar is Asia/Kolkata", () => {
  it("names Asia/Kolkata as the bucket time zone", () => {
    expect(ANALYTICS_BUCKET_TIME_ZONE).toBe("Asia/Kolkata");
  });

  it("enumerates day, week and month as the only granularities", () => {
    expect([...ANALYTICS_GRANULARITIES]).toEqual(["day", "week", "month"]);
  });

  it("reads an instant's IST day, not its UTC day", () => {
    // 18:30Z is 00:00 IST the next day: the IST day key is the 1st.
    expect(bucketKeyForInstant(new Date("2025-12-31T18:30:00.000Z"), "day")).toBe("2026-01-01");
  });

  it("keeps the last instant of the IST day in that day", () => {
    expect(bucketKeyForInstant(new Date("2025-12-31T18:29:59.999Z"), "day")).toBe("2025-12-31");
  });

  it("puts an instant's IST month in the January bucket although UTC is still December", () => {
    expect(bucketKeyForInstant(new Date("2025-12-31T18:30:00.000Z"), "month")).toBe("2026-01");
  });

  it("keeps an instant inside the December IST month in the December bucket", () => {
    expect(bucketKeyForInstant(new Date("2025-12-31T18:29:59.999Z"), "month")).toBe("2025-12");
  });

  it("buckets an instant's IST week by its Monday", () => {
    // 2026-01-01 is a Thursday; its IST week starts Monday 2025-12-29.
    expect(bucketKeyForInstant(new Date("2025-12-31T18:30:00.000Z"), "week")).toBe("2025-12-29");
  });
});

describe("U2 — week buckets start on Monday", () => {
  it("keeps a day key unchanged at day granularity", () => {
    expect(bucketKeyForDateKey("2026-01-01", "day")).toBe("2026-01-01");
  });

  it("buckets a Thursday into the Monday that opened its week", () => {
    expect(bucketKeyForDateKey("2026-01-01", "week")).toBe("2025-12-29");
  });

  it("buckets a Sunday into the Monday that opened its week, not the next one", () => {
    expect(bucketKeyForDateKey("2026-01-04", "week")).toBe("2025-12-29");
  });

  it("keeps a Monday on itself", () => {
    expect(bucketKeyForDateKey("2026-01-05", "week")).toBe("2026-01-05");
  });

  it("buckets a week that straddles a month boundary by its Monday in the earlier month", () => {
    // 2026-02-01 is a Sunday; its week opened Monday 2026-01-26.
    expect(bucketKeyForDateKey("2026-02-01", "week")).toBe("2026-01-26");
  });

  it("buckets a week that straddles a year boundary by its Monday in the earlier year", () => {
    expect(bucketKeyForDateKey("2026-01-02", "week")).toBe("2025-12-29");
  });
});

describe("U2 — month buckets are the calendar month", () => {
  it("buckets the last day of a month into that month", () => {
    expect(bucketKeyForDateKey("2026-01-31", "month")).toBe("2026-01");
  });

  it("buckets the first day of a month into that month", () => {
    expect(bucketKeyForDateKey("2026-02-01", "month")).toBe("2026-02");
  });

  it("buckets December into its own year-month", () => {
    expect(bucketKeyForDateKey("2026-12-31", "month")).toBe("2026-12");
  });
});

describe("U2 — rebucketing sums a window's days", () => {
  /** Fourteen consecutive days of `1`, 2026-01-26 through 2026-02-08. */
  const fortnight: readonly MetricDayPoint[] = [
    { dateKey: "2026-01-26", value: 1 },
    { dateKey: "2026-01-27", value: 1 },
    { dateKey: "2026-01-28", value: 1 },
    { dateKey: "2026-01-29", value: 1 },
    { dateKey: "2026-01-30", value: 1 },
    { dateKey: "2026-01-31", value: 1 },
    { dateKey: "2026-02-01", value: 1 },
    { dateKey: "2026-02-02", value: 1 },
    { dateKey: "2026-02-03", value: 1 },
    { dateKey: "2026-02-04", value: 1 },
    { dateKey: "2026-02-05", value: 1 },
    { dateKey: "2026-02-06", value: 1 },
    { dateKey: "2026-02-07", value: 1 },
    { dateKey: "2026-02-08", value: 1 },
  ];

  it("sums a fortnight into two Monday-anchored weeks across the month boundary", () => {
    expect(rebucketSeries(fortnight, "week")).toEqual([
      { dateKey: "2026-01-26", value: 7 },
      { dateKey: "2026-02-02", value: 7 },
    ]);
  });

  it("splits a fortnight into two month buckets", () => {
    expect(rebucketSeries(fortnight, "month")).toEqual([
      { dateKey: "2026-01", value: 6 },
      { dateKey: "2026-02", value: 8 },
    ]);
  });

  it("returns the days unchanged at day granularity", () => {
    expect(rebucketSeries(fortnight, "day")).toEqual(fortnight);
  });

  it("answers an empty series for an empty window", () => {
    expect(rebucketSeries([], "week")).toEqual([]);
  });

  it("orders the buckets ascending even when the input days are not sorted", () => {
    const unsorted: readonly MetricDayPoint[] = [
      { dateKey: "2026-02-03", value: 4 },
      { dateKey: "2026-01-27", value: 2 },
    ];

    expect(rebucketSeries(unsorted, "week")).toEqual([
      { dateKey: "2026-01-26", value: 2 },
      { dateKey: "2026-02-02", value: 4 },
    ]);
  });

  it("sums two days of the same bucket into one element", () => {
    const sameWeek: readonly MetricDayPoint[] = [
      { dateKey: "2026-01-27", value: 10 },
      { dateKey: "2026-01-29", value: 5 },
    ];

    expect(rebucketSeries(sameWeek, "week")).toEqual([{ dateKey: "2026-01-26", value: 15 }]);
  });

  it("does not mutate the points it was given", () => {
    const points: MetricDayPoint[] = [
      { dateKey: "2026-01-27", value: 10 },
      { dateKey: "2026-01-29", value: 5 },
    ];

    rebucketSeries(points, "week");

    expect(points).toEqual([
      { dateKey: "2026-01-27", value: 10 },
      { dateKey: "2026-01-29", value: 5 },
    ]);
  });
});

describe("U2 — the granularity parameter", () => {
  it("defaults to day when the parameter is absent", () => {
    expect(parseAnalyticsGranularity(null)).toBe("day");
  });

  it("defaults to day when the parameter is blank", () => {
    expect(parseAnalyticsGranularity("")).toBe("day");
  });

  it("accepts week", () => {
    expect(parseAnalyticsGranularity("week")).toBe("week");
  });

  it("accepts month", () => {
    expect(parseAnalyticsGranularity("month")).toBe("month");
  });

  it("refuses an unknown granularity with 422 validation_failed naming granularity", () => {
    let thrown: unknown;
    try {
      parseAnalyticsGranularity("year");
      thrown = undefined;
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(AppError);
    expect(thrown).toMatchObject({ code: "validation_failed", status: 422 });
    expect(fieldPaths(thrown)).toEqual(["granularity"]);
  });

  it("refuses an upper-cased granularity rather than coercing it", () => {
    let thrown: unknown;
    try {
      parseAnalyticsGranularity("WEEK");
      thrown = undefined;
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toMatchObject({ code: "validation_failed" });
  });
});
