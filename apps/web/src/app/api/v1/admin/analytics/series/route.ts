import { dateKeySchema, isoDateTimeSchema } from "@openpic/contracts";
import { z } from "zod";

import { adminAuthStage } from "@/server/admin/define-admin-mutation";
import {
  ANALYTICS_GRANULARITIES,
  parseAnalyticsGranularity,
  rebucketSeries,
} from "@/server/analytics/buckets";
import { readPlatformDailySeries } from "@/server/analytics/daily";
import { validateAnalyticsRange } from "@/server/analytics/date-range";
import {
  parsePlatformMetric,
  PLATFORM_ANALYTICS_NOTE,
  type PlatformMetric,
} from "@/server/analytics/platform-metrics";
import { getDb } from "@/server/db/mongo";
import { defineRoute } from "@/server/http/define-route";
import { systemClock } from "@/server/runtime/clock";

/**
 * `GET /api/v1/admin/analytics/series` — one metric's chart (OP-152 §2, contract
 * §9.11; schema §20.1; ADR-1023 §D3).
 *
 * The series is the stored platform rollups, re-bucketed on the rollup's own
 * Kolkata calendar: `day` keeps the stored keys (a day with no stored row is
 * absent, never a synthetic zero), `week` keys are the Monday that opened the
 * IST week and `month` keys are `YYYY-MM`.
 *
 * `metric` is a closed vocabulary, so a typo is a `422` naming the parameter
 * rather than a `200` with an empty chart.
 */

/** The §9.11 series body. */
const seriesResponseSchema = z.object({
  metric: z.string(),
  from: dateKeySchema,
  to: dateKeySchema,
  granularity: z.enum(ANALYTICS_GRANULARITIES),
  series: z.array(z.object({ dateKey: z.string(), value: z.number().int() })),
  computedAt: isoDateTimeSchema,
  note: z.string(),
});

/** The day's stored value for one metric. */
function valueOf(counts: Record<string, number>, metric: PlatformMetric): number {
  return new Map(Object.entries(counts)).get(metric) ?? 0;
}

export const GET = defineRoute({
  route: "/api/v1/admin/analytics/series",
  response: seriesResponseSchema,
  auth: adminAuthStage(),
  handler: async (ctx) => {
    const params = new URL(ctx.request.url).searchParams;
    const metric = parsePlatformMetric(params.get("metric"));
    const granularity = parseAnalyticsGranularity(params.get("granularity"));
    const range = validateAnalyticsRange(params.get("from") ?? "", params.get("to") ?? "");

    const days = await readPlatformDailySeries(getDb(), range);

    return {
      body: {
        metric,
        from: range.from,
        to: range.to,
        granularity,
        series: rebucketSeries(
          days.map((day) => ({ dateKey: day.dateKey, value: valueOf(day.counts, metric) })),
          granularity
        ),
        computedAt: systemClock.now().toISOString(),
        note: PLATFORM_ANALYTICS_NOTE,
      },
    };
  },
});
