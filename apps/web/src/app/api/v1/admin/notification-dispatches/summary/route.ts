import { z } from "zod";

import {
  buildDispatchFilter,
  dispatchCountTotal,
  dispatchSummaryRates,
  type DispatchCounts,
} from "@/server/admin/dispatch-forensics";
import { adminAuthStage } from "@/server/admin/define-admin-mutation";
import { COLLECTIONS } from "@/server/db/collections";
import { getDb } from "@/server/db/mongo";
import { defineRoute } from "@/server/http/define-route";
import { appError } from "@/server/http/errors";
import { platformRepo } from "@/server/repos";

/**
 * `GET /api/v1/admin/notification-dispatches/summary` — deliverability rates
 * (OP-147 §2, contract §9.5; ADR-1011 §D5).
 *
 * The same window the list reads, aggregated per group. `total` and `counts`
 * cover **every** row in the window; with `groupBy=skipReason` only
 * `status: "skipped"` rows form buckets, because the rates are shares of every
 * attempt and dropping the other rows would change what the field means.
 */

/** The group-by values §9.5 allows. */
const GROUP_BY = ["typeKey", "channel", "skipReason"] as const;
type GroupBy = (typeof GROUP_BY)[number];

/** The per-status counts shape. */
const countsSchema = z.object({
  queued: z.number(),
  sent: z.number(),
  delivered: z.number(),
  failed: z.number(),
  skipped: z.number(),
  bounced: z.number(),
  deferred: z.number(),
});

/** The four rates shape. */
const ratesSchema = z.object({
  sent: z.number(),
  delivered: z.number(),
  bounce: z.number(),
  skip: z.number(),
});

/** The summary envelope. */
const summarySchema = z.object({
  from: z.string(),
  to: z.string(),
  groupBy: z.string(),
  total: z.number(),
  counts: countsSchema,
  rates: ratesSchema,
  buckets: z.array(
    z.object({ key: z.string(), total: z.number(), counts: countsSchema, rates: ratesSchema })
  ),
});

/** A mutable copy of {@link DispatchCounts}. */
type CountsRow = { -readonly [K in keyof DispatchCounts]: number };

/** A zeroed counts row. */
function zeroCounts(): CountsRow {
  return { queued: 0, sent: 0, delivered: 0, failed: 0, skipped: 0, bounced: 0, deferred: 0 };
}

/** Add one status count into a counts row; an unknown status is ignored. */
function addStatus(counts: CountsRow, status: string, count: number): void {
  switch (status) {
    case "queued":
      counts.queued += count;
      break;
    case "sent":
      counts.sent += count;
      break;
    case "delivered":
      counts.delivered += count;
      break;
    case "failed":
      counts.failed += count;
      break;
    case "skipped":
      counts.skipped += count;
      break;
    case "bounced":
      counts.bounced += count;
      break;
    case "deferred":
      counts.deferred += count;
      break;
    default:
      break;
  }
}

export const GET = defineRoute({
  route: "/api/v1/admin/notification-dispatches/summary",
  response: summarySchema,
  auth: adminAuthStage(),
  handler: async (ctx) => {
    const params = new URL(ctx.request.url).searchParams;
    const rawGroupBy = params.get("groupBy") ?? "typeKey";
    if (!(GROUP_BY as readonly string[]).includes(rawGroupBy)) {
      throw appError("validation_failed", { details: { fields: ["groupBy"] } });
    }
    const groupBy = rawGroupBy as GroupBy;
    const filter = buildDispatchFilter(params);

    const rows = await platformRepo(getDb())
      .collection(COLLECTIONS.dispatches)
      .aggregate([
        { $match: filter },
        {
          $group: {
            _id: {
              status: "$status",
              key: groupBy === "skipReason" ? "$skipReason" : `$${groupBy}`,
            },
            count: { $sum: 1 },
          },
        },
      ])
      .toArray();

    const counts = zeroCounts();
    const buckets = new Map<string, DispatchCounts>();
    let total = 0;

    for (const row of rows) {
      const status = String((row._id as { status?: unknown }).status);
      const count = Number(row.count);
      total += count;
      addStatus(counts, status, count);

      const key = (row._id as { key?: unknown }).key;
      if (typeof key !== "string" || (groupBy === "skipReason" && status !== "skipped")) {
        continue;
      }
      const bucket = buckets.get(key) ?? zeroCounts();
      addStatus(bucket, status, count);
      buckets.set(key, bucket);
    }

    const bucketRows = [...buckets.entries()]
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, bucket]) => ({
        key,
        total: dispatchCountTotal(bucket),
        counts: bucket,
        rates: dispatchSummaryRates(bucket),
      }));

    return {
      body: {
        from: params.get("from") ?? "",
        to: params.get("to") ?? "",
        groupBy,
        total,
        counts,
        rates: dispatchSummaryRates(counts),
        buckets: bucketRows,
      },
    };
  },
});
