import { dateKeySchema, isoDateTimeSchema } from "@openpic/contracts";
import { z } from "zod";

import { adminAuthStage } from "@/server/admin/define-admin-mutation";
import { readPlatformDailySeries } from "@/server/analytics/daily";
import { validateAnalyticsRange, type AnalyticsRange } from "@/server/analytics/date-range";
import { comparePeriods } from "@/server/analytics/platform-delta";
import {
  isPlatformMetric,
  PLATFORM_ANALYTICS_METRICS,
  PLATFORM_ANALYTICS_NOTE,
  type PlatformMetric,
} from "@/server/analytics/platform-metrics";
import { monthlyRecurringRevenueMinor } from "@/server/analytics/revenue";
import { COLLECTIONS } from "@/server/db/collections";
import { getDb } from "@/server/db/mongo";
import { defineRoute } from "@/server/http/define-route";
import { platformRepo } from "@/server/repos";
import { systemClock } from "@/server/runtime/clock";

/**
 * `GET /api/v1/admin/analytics/overview` — the platform dashboard's first paint
 * (OP-152 §1, contract §9.11; schema §20.1, §14.3; ADR-1023).
 *
 * Every total is the sum of the stored `analyticsDaily` platform days for the
 * requested window, beside the same sum over the window immediately before it,
 * so no figure is aggregated from a transactional collection at request time.
 * MRR and the two tenant mixes are the one exception the card allows: they
 * describe the current state, so they are read from `subscriptions` alone.
 *
 * Money is integer minor units — the `currency` sits beside it, once per body.
 * An empty window answers every metric at zero rather than `404`, and a zero
 * previous window answers `deltaPercent: null` rather than `Infinity`
 * (ADR-1023 §D2).
 */

/** The caveat the reads carry while today's rollup is still pending. */
const NOTE = PLATFORM_ANALYTICS_NOTE;

/** The body's currency: every amount is in the platform's settlement currency. */
const CURRENCY = "INR";

/** Milliseconds in one calendar day. */
const MS_PER_DAY = 86_400_000;

/** One metric's served comparison. */
const metricComparisonSchema = z.object({
  current: z.number().int(),
  previous: z.number().int(),
  deltaPercent: z.number().nullable(),
});

/** The §9.11 overview body. */
const overviewResponseSchema = z.object({
  from: dateKeySchema,
  to: dateKeySchema,
  previous: z.object({ from: dateKeySchema, to: dateKeySchema }),
  currency: z.literal(CURRENCY),
  metrics: z.record(z.string(), metricComparisonSchema),
  revenue: z.object({
    mrrMinor: z.number().int(),
    pastDueCohort: z.number().int(),
  }),
  tenants: z.object({
    byPlan: z.record(z.string(), z.number().int()),
    byStatus: z.record(z.string(), z.number().int()),
  }),
  computedAt: isoDateTimeSchema,
  note: z.string(),
});

/** The stored subscription fields this read uses (§14.3). */
interface SubscriptionRow {
  readonly status?: unknown;
  readonly billingCycle?: unknown;
  readonly amountMinor?: unknown;
  readonly activePlanKey?: unknown;
}

/** The `YYYY-MM-DD` key `days` away from `dateKey` (negative moves back). */
function shiftDay(dateKey: string, days: number): string {
  return new Date(Date.parse(`${dateKey}T00:00:00.000Z`) + days * MS_PER_DAY)
    .toISOString()
    .slice(0, 10);
}

/**
 * The window immediately before the requested one, at the same inclusive length
 * (ADR-1023 §D2).
 *
 * @param range - The requested window.
 * @returns The previous window, ending the day before `range.from`.
 */
function previousWindow(range: AnalyticsRange): AnalyticsRange {
  const to = shiftDay(range.from, -1);
  return { from: shiftDay(to, -(range.days - 1)), to, days: range.days };
}

/** Sum one side of the window, metric by metric. */
function sumCounts(
  days: readonly { readonly counts: Record<string, number> }[]
): Map<PlatformMetric, number> {
  const totals = new Map<PlatformMetric, number>();
  for (const day of days) {
    for (const [metric, value] of Object.entries(day.counts)) {
      if (isPlatformMetric(metric)) {
        totals.set(metric, (totals.get(metric) ?? 0) + value);
      }
    }
  }
  return totals;
}

/** Count the rows of a map by one string field. */
function countBy(
  rows: readonly SubscriptionRow[],
  field: (row: SubscriptionRow) => unknown
): Record<string, number> {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const key = field(row);
    if (typeof key === "string" && key !== "") {
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return Object.fromEntries(counts);
}

export const GET = defineRoute({
  route: "/api/v1/admin/analytics/overview",
  response: overviewResponseSchema,
  auth: adminAuthStage(),
  handler: async (ctx) => {
    const params = new URL(ctx.request.url).searchParams;
    const range = validateAnalyticsRange(params.get("from") ?? "", params.get("to") ?? "");
    const previous = previousWindow(range);

    const db = getDb();
    // One read covers both windows: the previous one ends the day before the
    // requested one starts, so the two together are one contiguous span.
    const days = await readPlatformDailySeries(db, {
      from: previous.from,
      to: range.to,
      days: range.days + previous.days,
    });
    const currentDays = days.filter((day) => day.dateKey >= range.from);
    const previousDays = days.filter((day) => day.dateKey < range.from);
    const current = sumCounts(currentDays);
    const previousTotals = sumCounts(previousDays);

    const subscriptions = (await platformRepo(db)
      .collection(COLLECTIONS.subscriptions)
      .find({}, { projection: { status: 1, billingCycle: 1, amountMinor: 1, activePlanKey: 1 } })
      .toArray()) as SubscriptionRow[];

    const latestComputedAt = days.reduce<Date | null>(
      (latest, day) =>
        day.computedAt !== null && (latest === null || day.computedAt > latest)
          ? day.computedAt
          : latest,
      null
    );
    const maxDateKey = days.at(-1)?.dateKey ?? "none";
    // The tag moves when a later day lands, so a client caching for a minute
    // still sees a new rollup (ADR-1023 §D8).
    const etag = `"op152-${range.from}-${range.to}-${maxDateKey}-${String(
      latestComputedAt?.getTime() ?? 0
    )}"`;

    return {
      body: {
        from: range.from,
        to: range.to,
        previous: { from: previous.from, to: previous.to },
        currency: CURRENCY,
        metrics: Object.fromEntries(
          PLATFORM_ANALYTICS_METRICS.map((metric) => [
            metric,
            comparePeriods(current.get(metric) ?? 0, previousTotals.get(metric) ?? 0),
          ])
        ),
        revenue: {
          mrrMinor: monthlyRecurringRevenueMinor(
            subscriptions.map((row) => ({
              status: typeof row.status === "string" ? row.status : "",
              billingCycle: typeof row.billingCycle === "string" ? row.billingCycle : "",
              amountMinor: typeof row.amountMinor === "number" ? row.amountMinor : 0,
            }))
          ),
          pastDueCohort: subscriptions.filter((row) => row.status === "past_due").length,
        },
        tenants: {
          byPlan: countBy(subscriptions, (row) => row.activePlanKey),
          byStatus: countBy(subscriptions, (row) => row.status),
        },
        computedAt: (latestComputedAt ?? systemClock.now()).toISOString(),
        note: NOTE,
      },
      headers: { "cache-control": "private, max-age=60", etag },
    };
  },
});
