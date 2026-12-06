import { ObjectId, type Document } from "mongodb";
import { z } from "zod";

import { adminAuthStage } from "@/server/admin/define-admin-mutation";
import { COLLECTIONS } from "@/server/db/collections";
import { getDb } from "@/server/db/mongo";
import { buildCursorPage, parsePageQuery } from "@/server/http/cursor";
import { defineRoute } from "@/server/http/define-route";
import { appError } from "@/server/http/errors";
import { platformRepo } from "@/server/repos";

/**
 * `GET /api/v1/admin/audit-logs` — the audit browser (OP-151 §1, contract §9.9,
 * schema §20.2; ADR-1021 §D7/§D8).
 *
 * Read-only by design: no write, update or delete route exists on this path,
 * and `admin-audit-log-registry.test.ts` refuses to register one. The reader is
 * the filter §9.9 documents plus the shared §0.8 cursor, newest-first on `at`
 * (the sort key both §20.2 index shapes end in) with `_id` as the tiebreaker.
 *
 * A row is served as the ledger holds it, except: `id` replaces `_id`, and
 * `tenantId`/`reason` read `null` where the stored row carries none (a
 * platform-level row has no `tenantId`).
 */

/** One served audit row. */
const auditLogRowSchema = z.object({
  id: z.string(),
  action: z.string(),
  actor: z.object({ kind: z.string(), id: z.string() }),
  target: z.object({ kind: z.string(), id: z.string() }),
  tenantId: z.string().nullable(),
  before: z.record(z.string(), z.unknown()),
  after: z.record(z.string(), z.unknown()),
  reason: z.string().nullable(),
  at: z.string(),
});

/** The §0.8 page envelope. */
const auditLogPageSchema = z.object({
  data: z.array(auditLogRowSchema),
  page: z.object({
    nextCursor: z.string().nullable(),
    hasMore: z.boolean(),
    limit: z.number().int().positive(),
  }),
});

/** Refuse an unusable query value with §0.6's `validation_failed` shape. */
function refuse(field: string): never {
  throw appError("validation_failed", { details: { fields: [field] } });
}

/** Parse an ISO instant, refusing a value that names no instant. */
function parseInstant(value: string, field: string): Date {
  const time = Date.parse(value);
  if (Number.isNaN(time)) {
    refuse(field);
  }
  return new Date(time);
}

/**
 * Build the Mongo filter the §9.9 reader runs.
 *
 * Each documented parameter selects on its own field; `from`/`to` are an
 * inclusive window on `at` (`$gte`/`$lte`), matching the shipped dispatch
 * reader. A blank value is absent, never a filter.
 *
 * @param params - The route's search parameters.
 * @returns The filter document.
 */
function buildAuditLogFilter(params: URLSearchParams): Document {
  const filter: Document = {};

  const scalar: readonly [query: string, field: string][] = [
    ["tenantId", "tenantId"],
    ["actorId", "actor.id"],
    ["action", "action"],
    ["targetKind", "target.kind"],
    ["targetId", "target.id"],
  ];
  for (const [query, field] of scalar) {
    const value = params.get(query);
    if (value !== null && value.trim() !== "") {
      filter[field] = value;
    }
  }

  const window: Document = {};
  const from = params.get("from");
  if (from !== null && from.trim() !== "") {
    window.$gte = parseInstant(from, "from");
  }
  const to = params.get("to");
  if (to !== null && to.trim() !== "") {
    window.$lte = parseInstant(to, "to");
  }
  if (Object.keys(window).length > 0) {
    filter.at = window;
  }

  return filter;
}

/** A stored value as a redaction-ready record. */
function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** A stored string, or `null` where the row carries none. */
function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/** A stored string, read as `""` where the row carries none. */
function textOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** Render a stored instant as ISO-8601. */
function isoOf(value: unknown): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

/** Project one stored row onto its wire shape (`_id` never leaves). */
function auditLogWireRow(row: Document): z.infer<typeof auditLogRowSchema> {
  const actor = recordOf(row.actor);
  const target = recordOf(row.target);
  return {
    id: String(row._id),
    action: typeof row.action === "string" ? row.action : "",
    actor: { kind: textOf(actor.kind), id: textOf(actor.id) },
    target: { kind: textOf(target.kind), id: textOf(target.id) },
    tenantId: stringOrNull(row.tenantId),
    before: recordOf(row.before),
    after: recordOf(row.after),
    reason: stringOrNull(row.reason),
    at: isoOf(row.at),
  };
}

export const GET = defineRoute({
  route: "/api/v1/admin/audit-logs",
  response: auditLogPageSchema,
  auth: adminAuthStage(),
  handler: async (ctx) => {
    const params = new URL(ctx.request.url).searchParams;
    const { limit, cursor } = parsePageQuery(params);
    const filter = buildAuditLogFilter(params);

    const conditions: Document[] = [filter];
    if (cursor !== null) {
      if (!/^[0-9a-f]{24}$/i.test(cursor.i)) {
        throw appError("invalid_cursor");
      }
      const keyedAt = new Date(Number(cursor.c));
      if (Number.isNaN(keyedAt.getTime())) {
        throw appError("invalid_cursor");
      }
      conditions.push({
        $or: [{ at: { $lt: keyedAt } }, { at: keyedAt, _id: { $lt: new ObjectId(cursor.i) } }],
      });
    }

    const rows = await platformRepo(getDb())
      .collection(COLLECTIONS.auditLogs)
      .find(conditions.length === 1 ? filter : { $and: conditions })
      .sort({ at: -1, _id: -1 })
      .limit(limit + 1)
      .toArray();

    const page = buildCursorPage(rows, limit, (row) => ({
      c: String((row.at as Date).getTime()),
      i: String(row._id),
    }));

    return {
      body: {
        data: page.items.map(auditLogWireRow),
        page: { nextCursor: page.nextCursor, hasMore: page.hasMore, limit },
      },
    };
  },
});
