import { ObjectId } from "mongodb";
import { z } from "zod";

import { adminAuthStage } from "@/server/admin/define-admin-mutation";
import { COLLECTIONS } from "@/server/db/collections";
import { getDb } from "@/server/db/mongo";
import { buildCursorPage, parsePageQuery } from "@/server/http/cursor";
import { defineRoute } from "@/server/http/define-route";
import { appError } from "@/server/http/errors";
import { platformRepo } from "@/server/repos";

/**
 * `GET /api/v1/admin/webhook-events` — the webhook inbox (OP-149 §5, contract
 * §9.7, schema §18.4).
 *
 * The one admin read where a raw provider payload is deliberately visible: §18.4
 * stores `rawPayload` precisely so an incident can be diagnosed without the
 * vendor's dashboard, and §0.15's never-return table is about audiences, not
 * about the store. The driver's `_id` is still served as `id`.
 */

/** One inbox row, the raw payload verbatim. */
const inboxRowSchema = z.object({
  id: z.string(),
  provider: z.string(),
  env: z.string(),
  eventType: z.string(),
  providerEventId: z.string().nullable(),
  receivedAt: z.string(),
  processedAt: z.string().nullable(),
  processResult: z.string().nullable(),
  processError: z.string().nullable(),
  rawPayload: z.unknown(),
});

/** The list envelope. */
const inboxPageSchema = z.object({
  data: z.array(inboxRowSchema),
  page: z.object({
    nextCursor: z.string().nullable(),
    hasMore: z.boolean(),
    limit: z.number().int().positive(),
  }),
});

const OBJECT_ID_HEX = /^[0-9a-f]{24}$/i;

/** Render a stored instant as ISO-8601, or `null`. */
function iso(value: unknown): string | null {
  return value instanceof Date ? value.toISOString() : null;
}

/** Read a stored value as a string, or `null`. */
function textOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

export const GET = defineRoute({
  route: "/api/v1/admin/webhook-events",
  response: inboxPageSchema,
  auth: adminAuthStage(),
  handler: async (ctx) => {
    const params = new URL(ctx.request.url).searchParams;
    const { limit, cursor } = parsePageQuery(params);

    const filter: Record<string, unknown> = {};
    const provider = params.get("provider");
    if (provider !== null && provider !== "") {
      filter.provider = provider;
    }
    const processed = params.get("processed");
    if (processed === "false") {
      filter.processedAt = null;
    } else if (processed === "true") {
      filter.processedAt = { $ne: null };
    }

    const conditions: Record<string, unknown>[] = [filter];
    if (cursor !== null) {
      if (!OBJECT_ID_HEX.test(cursor.i)) {
        throw appError("invalid_cursor");
      }
      const keyedAt = new Date(Number(cursor.c));
      if (Number.isNaN(keyedAt.getTime())) {
        throw appError("invalid_cursor");
      }
      conditions.push({
        $or: [
          { receivedAt: { $lt: keyedAt } },
          { receivedAt: keyedAt, _id: { $lt: new ObjectId(cursor.i) } },
        ],
      });
    }

    const rows = (await platformRepo(getDb())
      .collection(COLLECTIONS.providerWebhookEvents)
      .find({ $and: conditions })
      .sort({ receivedAt: -1, _id: -1 })
      .limit(limit + 1)
      .toArray()) as readonly Record<string, unknown>[];

    const page = buildCursorPage(rows, limit, (row) => ({
      c: String((row.receivedAt as Date).getTime()),
      i: String(row._id),
    }));

    return {
      body: {
        data: page.items.map((row) => ({
          id: String(row._id),
          provider: typeof row.provider === "string" ? row.provider : "",
          env: typeof row.env === "string" ? row.env : "",
          eventType: typeof row.eventType === "string" ? row.eventType : "",
          providerEventId: textOrNull(row.providerEventId),
          receivedAt: iso(row.receivedAt) ?? new Date(0).toISOString(),
          processedAt: iso(row.processedAt),
          processResult: textOrNull(row.processResult),
          processError: textOrNull(row.processError),
          rawPayload: row.rawPayload ?? null,
        })),
        page: { nextCursor: page.nextCursor, hasMore: page.hasMore, limit },
      },
    };
  },
});
