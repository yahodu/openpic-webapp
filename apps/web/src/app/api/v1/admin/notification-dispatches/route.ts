import { ObjectId } from "mongodb";
import { z } from "zod";

import { buildDispatchFilter, contactHashPrefix } from "@/server/admin/dispatch-forensics";
import { adminAuthStage } from "@/server/admin/define-admin-mutation";
import { COLLECTIONS } from "@/server/db/collections";
import { getDb } from "@/server/db/mongo";
import { buildCursorPage, parsePageQuery } from "@/server/http/cursor";
import { defineRoute } from "@/server/http/define-route";
import { appError } from "@/server/http/errors";
import { platformRepo } from "@/server/repos";

/**
 * `GET /api/v1/admin/notification-dispatches` — the support ledger view
 * (OP-147 §1, contract §9.5, schema §19.5; ADR-1011 §D2/§D4).
 *
 * Newest-first on `queuedAt`, paged with the shared `?limit=`/`?cursor=` codec.
 * A row publishes six characters of `contactHash` and **never** the stored
 * `subject`/`body`, on any type: the ledger's copy exists for a redelivery, not
 * for a support console, and an OTP body must not reach a reader (rule 6).
 */

/** The list row: the ledger's facts, the copy never among them. */
const dispatchRowSchema = z.object({
  id: z.string(),
  userId: z.string().nullable(),
  eventId: z.string().nullable(),
  typeKey: z.string(),
  channelGroup: z.string(),
  channel: z.string(),
  status: z.string(),
  skipReason: z.string().nullable(),
  until: z.string().nullable(),
  contactHashPrefix: z.string().nullable(),
  templateVersion: z.number().nullable(),
  dedupeKey: z.string().nullable(),
  providerRef: z
    .object({ provider: z.string(), env: z.string(), messageId: z.string() })
    .nullable(),
  attempts: z.number(),
  lastError: z.unknown(),
  queuedAt: z.string().nullable(),
  sentAt: z.string().nullable(),
  deliveredAt: z.string().nullable(),
  failedAt: z.string().nullable(),
  notificationId: z.string().nullable(),
});

/** The list envelope. */
const dispatchPageSchema = z.object({
  data: z.array(dispatchRowSchema),
  page: z.object({
    nextCursor: z.string().nullable(),
    hasMore: z.boolean(),
    limit: z.number().int().positive(),
  }),
});

/** The stored copy and the raw digest are never read out of the database. */
const DISPATCH_PROJECTION = {
  userId: 1,
  eventId: 1,
  typeKey: 1,
  channelGroup: 1,
  channel: 1,
  status: 1,
  skipReason: 1,
  until: 1,
  contactHash: 1,
  templateVersion: 1,
  dedupeKey: 1,
  providerRef: 1,
  attempts: 1,
  lastError: 1,
  queuedAt: 1,
  sentAt: 1,
  deliveredAt: 1,
  failedAt: 1,
  notificationId: 1,
} as const;

/** Render a stored instant as ISO-8601, or `null`. */
function isoOrNull(value: unknown): string | null {
  return value instanceof Date ? value.toISOString() : null;
}

/** Render a stored id as 24-hex, or `null`. */
function hexOrNull(value: unknown): string | null {
  return value instanceof ObjectId ? value.toHexString() : null;
}

/** Project the stored provider reference, or `null` when the row carries none. */
function providerRefOf(
  value: unknown
): { provider: string; env: string; messageId: string } | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const ref = value as Record<string, unknown>;
  return typeof ref.provider === "string" &&
    typeof ref.env === "string" &&
    typeof ref.messageId === "string"
    ? { provider: ref.provider, env: ref.env, messageId: ref.messageId }
    : null;
}

export const GET = defineRoute({
  route: "/api/v1/admin/notification-dispatches",
  response: dispatchPageSchema,
  auth: adminAuthStage(),
  handler: async (ctx) => {
    const params = new URL(ctx.request.url).searchParams;
    const { limit, cursor } = parsePageQuery(params);
    const filter = buildDispatchFilter(params);

    const conditions = [filter];
    if (cursor !== null) {
      if (!/^[0-9a-f]{24}$/i.test(cursor.i)) {
        throw appError("invalid_cursor");
      }
      const keyedAt = new Date(Number(cursor.c));
      if (Number.isNaN(keyedAt.getTime())) {
        throw appError("invalid_cursor");
      }
      conditions.push({
        $or: [
          { queuedAt: { $lt: keyedAt } },
          { queuedAt: keyedAt, _id: { $lt: new ObjectId(cursor.i) } },
        ],
      });
    }

    const rows: Record<string, unknown>[] = await platformRepo(getDb())
      .collection(COLLECTIONS.dispatches)
      .find(conditions.length === 1 ? filter : { $and: conditions }, {
        projection: DISPATCH_PROJECTION,
      })
      .sort({ queuedAt: -1, _id: -1 })
      .limit(limit + 1)
      .toArray();

    const page = buildCursorPage(rows, limit, (row) => ({
      // A row that violates §19.5's `queuedAt` degrades to the epoch key rather
      // than failing the page; such a cursor is terminal (ADR-1025 §D3).
      c: row.queuedAt instanceof Date ? String(row.queuedAt.getTime()) : "0",
      i: String(row._id),
    }));

    return {
      body: {
        data: page.items.map((row) => ({
          id: hexOrNull(row._id) ?? "",
          userId: hexOrNull(row.userId),
          eventId: hexOrNull(row.eventId),
          typeKey: typeof row.typeKey === "string" ? row.typeKey : "",
          channelGroup: typeof row.channelGroup === "string" ? row.channelGroup : "",
          channel: typeof row.channel === "string" ? row.channel : "",
          status: typeof row.status === "string" ? row.status : "",
          skipReason: typeof row.skipReason === "string" ? row.skipReason : null,
          until: isoOrNull(row.until),
          contactHashPrefix: contactHashPrefix(
            typeof row.contactHash === "string" ? row.contactHash : null
          ),
          templateVersion: typeof row.templateVersion === "number" ? row.templateVersion : null,
          dedupeKey: typeof row.dedupeKey === "string" ? row.dedupeKey : null,
          providerRef: providerRefOf(row.providerRef),
          attempts: typeof row.attempts === "number" ? row.attempts : 0,
          lastError: row.lastError ?? null,
          queuedAt: isoOrNull(row.queuedAt),
          sentAt: isoOrNull(row.sentAt),
          deliveredAt: isoOrNull(row.deliveredAt),
          failedAt: isoOrNull(row.failedAt),
          notificationId: hexOrNull(row.notificationId),
        })),
        page: { nextCursor: page.nextCursor, hasMore: page.hasMore, limit },
      },
    };
  },
});
