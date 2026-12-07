import { ObjectId } from "mongodb";
import { dateKeySchema, isoDateTimeSchema } from "@openpic/contracts";
import { z } from "zod";

import { adminAuthStage } from "@/server/admin/define-admin-mutation";
import { validateAnalyticsRange } from "@/server/analytics/date-range";
import {
  parsePlatformMetric,
  PLATFORM_ANALYTICS_NOTE,
  toPlatformMetricCounts,
} from "@/server/analytics/platform-metrics";
import { COLLECTIONS } from "@/server/db/collections";
import { getDb } from "@/server/db/mongo";
import { defineRoute } from "@/server/http/define-route";
import { appError } from "@/server/http/errors";
import { platformRepo } from "@/server/repos";
import { systemClock } from "@/server/runtime/clock";

/**
 * `GET /api/v1/admin/analytics/top-tenants` — who is using the platform most
 * (OP-152 §3, contract §9.11; schema §20.1; ADR-1023 §D4).
 *
 * The ranking sums one metric over the requested window for every tenant-scope
 * rollup row, descending. It serves the tenant **id** and the value and nothing
 * else: a name, slug or contact here would be the one place a platform read
 * leaked a person (§0.15).
 */

/** The default and largest page §9.11 allows. */
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;

/** The §9.11 ranking body. */
const topTenantsResponseSchema = z.object({
  metric: z.string(),
  from: dateKeySchema,
  to: dateKeySchema,
  data: z.array(z.object({ tenantId: z.string(), value: z.number().int() })),
  computedAt: isoDateTimeSchema,
  note: z.string(),
});

/** A stored tenant-scope row, as far as the ranking cares. */
interface TenantDailyRow {
  readonly scope?: { readonly id?: unknown };
  readonly metrics?: Record<string, unknown>;
  readonly platformMetrics?: Record<string, unknown>;
}

/** The tenant id a row names, as a hex string. */
function tenantIdOf(row: TenantDailyRow): string | null {
  const id = row.scope?.id;
  if (id instanceof ObjectId) {
    return id.toHexString();
  }
  return typeof id === "string" && id !== "" ? id : null;
}

/**
 * Decode the optional `limit` parameter.
 *
 * @param value - The raw `limit` value, `null` when absent.
 * @returns The validated limit, {@link DEFAULT_LIMIT} when absent.
 * @throws An `AppError` with code `validation_failed` (`422`) naming `limit`
 *   for anything that is not a whole number in `1..50`.
 */
function parseLimit(value: string | null): number {
  if (value === null || value === "") {
    return DEFAULT_LIMIT;
  }
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw appError("validation_failed", {
      details: {
        fields: [
          {
            path: "limit",
            code: "invalid",
            message: `Must be a whole number from 1 to ${String(MAX_LIMIT)}.`,
          },
        ],
      },
    });
  }
  return limit;
}

export const GET = defineRoute({
  route: "/api/v1/admin/analytics/top-tenants",
  response: topTenantsResponseSchema,
  auth: adminAuthStage(),
  handler: async (ctx) => {
    const params = new URL(ctx.request.url).searchParams;
    const metric = parsePlatformMetric(params.get("metric"));
    const limit = parseLimit(params.get("limit"));
    const range = validateAnalyticsRange(params.get("from") ?? "", params.get("to") ?? "");

    const rows = (await platformRepo(getDb())
      .collection(COLLECTIONS.analyticsDaily)
      .find({
        "scope.kind": "tenant",
        dateKey: { $gte: range.from, $lte: range.to },
      })
      .toArray()) as TenantDailyRow[];

    const totals = new Map<string, number>();
    for (const row of rows) {
      const tenantId = tenantIdOf(row);
      if (tenantId === null) {
        continue;
      }
      const counts = toPlatformMetricCounts(row.metrics, row.platformMetrics);
      const value = new Map(Object.entries(counts)).get(metric) ?? 0;
      totals.set(tenantId, (totals.get(tenantId) ?? 0) + value);
    }

    const data = [...totals]
      .map(([tenantId, value]) => ({ tenantId, value }))
      .sort((left, right) => right.value - left.value)
      .slice(0, limit);

    return {
      body: {
        metric,
        from: range.from,
        to: range.to,
        data,
        computedAt: systemClock.now().toISOString(),
        note: PLATFORM_ANALYTICS_NOTE,
      },
    };
  },
});
