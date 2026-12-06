import type { Document } from "mongodb";
import { ObjectId } from "mongodb";
import { z } from "zod";

import { adminAuthStage } from "@/server/admin/define-admin-mutation";
import { isoOf } from "@/server/compliance/serialize";
import { COLLECTIONS } from "@/server/db/collections";
import { getDb } from "@/server/db/mongo";
import { buildCursorPage, parsePageQuery } from "@/server/http/cursor";
import { defineRoute } from "@/server/http/define-route";
import { appError } from "@/server/http/errors";
import { platformRepo } from "@/server/repos";

/**
 * `GET /api/v1/admin/data-requests` — the privacy officer's DSR queue (OP-150
 * §1, contract §9.8, schema §20.3; ADR-1019).
 *
 * Sorted by `slaDueAt` ascending, so the most overdue request is the first row
 * the operator sees. `status`, `regulation` and `slaDueBefore` narrow the page.
 */

/** One row of the queue; `_id` never reaches the wire (§0.15). */
const queueRowSchema = z.object({
  id: z.string(),
  requestType: z.string(),
  regulation: z.string(),
  status: z.string(),
  slaDueAt: z.iso.datetime(),
});

/** The §0.8 list envelope. */
const queuePageSchema = z.object({
  data: z.array(queueRowSchema),
  page: z.object({
    nextCursor: z.string().nullable(),
    hasMore: z.boolean(),
    limit: z.number().int().positive(),
  }),
});

export const GET = defineRoute({
  route: "/api/v1/admin/data-requests",
  response: queuePageSchema,
  auth: adminAuthStage(),
  handler: async (ctx) => {
    const params = new URL(ctx.request.url).searchParams;
    const { limit, cursor } = parsePageQuery(params);
    const and: Document[] = [];

    const status = params.get("status");
    if (status !== null && status !== "") {
      and.push({ status });
    }

    const regulation = params.get("regulation");
    if (regulation !== null && regulation !== "") {
      and.push({ regulation });
    }

    const slaDueBefore = params.get("slaDueBefore");
    if (slaDueBefore !== null && slaDueBefore !== "") {
      const instant = new Date(slaDueBefore);
      if (Number.isNaN(instant.getTime())) {
        throw appError("validation_failed", {
          details: {
            fields: [
              {
                path: "slaDueBefore",
                code: "invalid_date",
                message: "Expected an ISO 8601 instant.",
              },
            ],
          },
        });
      }
      and.push({ slaDueAt: { $lt: instant } });
    }

    // The cursor is `(slaDueAt, _id)` so a shared due instant never skips a row.
    if (cursor !== null) {
      if (!ObjectId.isValid(cursor.i)) {
        throw appError("invalid_cursor");
      }
      const dueAt = new Date(cursor.c);
      if (Number.isNaN(dueAt.getTime())) {
        throw appError("invalid_cursor");
      }
      and.push({
        $or: [
          { slaDueAt: { $gt: dueAt } },
          { slaDueAt: dueAt, _id: { $gt: new ObjectId(cursor.i) } },
        ],
      });
    }

    const rows = (await platformRepo(getDb())
      .collection(COLLECTIONS.dataSubjectRequests)
      .find(and.length === 0 ? {} : { $and: and })
      .sort({ slaDueAt: 1, _id: 1 })
      .limit(limit + 1)
      .toArray()) as readonly Document[];

    const page = buildCursorPage(rows, limit, (row) => ({
      c: isoOf(row.slaDueAt),
      i: String(row._id),
    }));

    return {
      body: {
        data: page.items.map((row) => ({
          id: String(row._id),
          requestType: String(row.requestType),
          regulation: String(row.regulation),
          status: String(row.status),
          slaDueAt: isoOf(row.slaDueAt),
        })),
        page: { nextCursor: page.nextCursor, hasMore: page.hasMore, limit },
      },
    };
  },
});
