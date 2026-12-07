import { describe, expect, it } from "vitest";

import {
  PLATFORM_ANALYTICS_METRICS,
  isPlatformMetric,
  parsePlatformMetric,
} from "@/server/analytics/platform-metrics";
import { PLATFORM_METRIC_KEYS } from "@/test/factories/platform-analytics";
import { AppError } from "@/server/http/app-error";

/**
 * Unit — the platform metric enum and its query parser (OP-152 U4, contract
 * §9.11).
 *
 * `GET /admin/analytics/series?metric=…` names one metric, so `metric` is a
 * closed vocabulary, not free text: an unknown name must be refused with
 * `422 validation_failed` naming the parameter (Appendix A.2's `fields[]`
 * shape). If it were accepted, the route would answer `200` with an empty
 * series — a chart that draws "no activity" for a typo, which is exactly the
 * class of silent wrong answer this lane exists to avoid.
 *
 * The enum is also the **contract with the rollup**: the GREEN extends the
 * OP-139 rollup to write every key here, so a typo on either side has to red in
 * one place. `PLATFORM_METRIC_KEYS` (the fixture list every seeded spec builds
 * its rows from) is compared against the implementation's own enum below.
 *
 * ## Contract expected of the implementation
 *
 * ```
 * @/server/analytics/platform-metrics
 *   type PlatformMetric = <the 29 keys below>
 *   PLATFORM_ANALYTICS_METRICS: readonly PlatformMetric[]
 *   isPlatformMetric(value: string): value is PlatformMetric
 *   parsePlatformMetric(value: string | null): PlatformMetric
 * ```
 *
 * - The list is the twenty-nine **additive** metrics §9.11's overview covers:
 *   users (sign-ups, completed accounts, attendee-only, active), tenants (new),
 *   events (created, went live, ended), images (uploaded, processed, failed),
 *   selfies (submitted, matched, no-match), matches, notifications
 *   (sent/delivered/bounced for each of `in_app`/`email`/`sms`/`whatsapp`) and
 *   money (collected, refunded — in integer minor units). MRR is **not** in the
 *   enum: it is a snapshot served in the overview's `revenue` block, not a
 *   daily series.
 * - `parsePlatformMetric` throws `AppError("validation_failed")` with
 *   `details.fields` = `[{path: "metric", …}]` for anything that is not one of
 *   the twenty-nine, including `null` (the parameter is required) and the
 *   empty string.
 * - Membership is decided by **own** keys only: `"constructor"`,
 *   `"__proto__"` and `"toString"` are refused, so an implementation that uses
 *   the `in` operator or a bare object index cannot let a prototype member
 *   through as a metric.
 *
 * ## Assumptions
 *
 * - A1 — `metric` is required. §9.11 shows it in the query string without a
 *   default; a series has to name what it plots.
 * - A2 — the names are camelCase as written here. They are the wire spelling
 *   and the stored `metrics` key at once (schema §20.1's `metrics` block), so a
 *   rename is a schema change, not a display change.
 */

/** The refusal a call threw, failing when it returned normally. */
function caught(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to throw, but it returned");
}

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

describe("U4 — the metric enum is the twenty-nine additive metrics", () => {
  it("declares exactly twenty-nine metrics", () => {
    expect(PLATFORM_ANALYTICS_METRICS).toHaveLength(29);
  });

  it("declares each metric once", () => {
    expect(new Set(PLATFORM_ANALYTICS_METRICS).size).toBe(PLATFORM_ANALYTICS_METRICS.length);
  });

  it("matches the fixture key list the seeded specs build their rows from", () => {
    expect([...PLATFORM_ANALYTICS_METRICS].sort()).toEqual([...PLATFORM_METRIC_KEYS].sort());
  });

  it.each([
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
    "notificationsSentEmail",
    "notificationsDeliveredSms",
    "notificationsBouncedWhatsapp",
    "notificationsSentInApp",
    "revenueCollectedMinor",
    "revenueRefundedMinor",
  ])("counts %s among the additive metrics", (metric) => {
    expect(PLATFORM_ANALYTICS_METRICS).toContain(metric);
  });
});

describe("U4 — a known metric is accepted unchanged", () => {
  it.each([...PLATFORM_ANALYTICS_METRICS])("accepts %s", (metric) => {
    expect(parsePlatformMetric(metric)).toBe(metric);
  });

  it("reports a known metric as one", () => {
    expect(isPlatformMetric("imagesUploaded")).toBe(true);
  });
});

describe("U4 — an unknown metric is refused", () => {
  it("refuses an unknown name with 422 validation_failed naming metric", () => {
    const error = caught(() => parsePlatformMetric("gmv"));

    expect(error).toBeInstanceOf(AppError);
    expect(error).toMatchObject({ code: "validation_failed", status: 422 });
    expect(fieldPaths(error)).toEqual(["metric"]);
  });

  it("refuses an empty metric", () => {
    expect(caught(() => parsePlatformMetric(""))).toMatchObject({ code: "validation_failed" });
  });

  it("refuses an absent metric", () => {
    expect(caught(() => parsePlatformMetric(null))).toMatchObject({ code: "validation_failed" });
  });

  it("refuses a metric in the wrong case instead of coercing it", () => {
    expect(caught(() => parsePlatformMetric("UsersSignUps"))).toMatchObject({
      code: "validation_failed",
    });
  });

  it.each(["constructor", "__proto__", "toString", "hasOwnProperty"])(
    "refuses the object-prototype member %s",
    (metric) => {
      expect(caught(() => parsePlatformMetric(metric))).toMatchObject({
        code: "validation_failed",
      });
    }
  );

  it("reports an unknown name as not a metric", () => {
    expect(isPlatformMetric("gmv")).toBe(false);
  });
});
