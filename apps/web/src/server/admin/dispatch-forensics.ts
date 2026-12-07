import { ObjectId, type Document } from "mongodb";

import { appError } from "@/server/http/errors";

/**
 * The dispatch ledger's support-forensics arithmetic and filter (OP-147 §1/§2,
 * contract §9.5, schema §19.5; ADR-1011 §D1).
 *
 * `GET /admin/notification-dispatches` answers "why didn't this user get this
 * notification?" from MongoDB alone. Three pieces are pure and live here so
 * the routes stay wiring: the projected digest prefix, the list filter and the
 * rate arithmetic. The filter is a **capacity** contract — the integration
 * half (`admin-dispatch-index-usage.test.ts`) proves Mongo can serve it from
 * the §19.5 indexes.
 */

/** The seven fields a forensics query may filter on (not an index key set). */
export const DISPATCH_FILTER_FIELDS: readonly string[] = [
  "userId",
  "typeKey",
  "channel",
  "status",
  "skipReason",
  "eventId",
  "queuedAt",
];

/**
 * The seven §9.5 dispatch statuses. `deferred` is the ledger-local scheduling
 * state the quiet-hours path writes, so the admin filter must answer it
 * (ADR-1012).
 */
export const DISPATCH_STATUSES = [
  "queued",
  "sent",
  "delivered",
  "failed",
  "skipped",
  "bounced",
  "deferred",
] as const;

/** A §9.5 dispatch status. */
export type DispatchStatus = (typeof DISPATCH_STATUSES)[number];

/** The §19.5 `skipReason` vocabulary. */
const SKIP_REASONS: readonly string[] = [
  "user_opt_out",
  "no_verified_contact",
  "suppressed",
  "throttled",
  "deduped",
  "type_disabled",
  "quiet_hours_deferred",
];

/** The per-status counts of one window or bucket. */
export interface DispatchCounts {
  readonly queued: number;
  readonly sent: number;
  readonly delivered: number;
  readonly failed: number;
  readonly skipped: number;
  readonly bounced: number;
  readonly deferred: number;
}

/** The contract's four rates, named as §9.5 names them. */
export interface DispatchRates {
  readonly sent: number;
  readonly delivered: number;
  readonly bounce: number;
  readonly skip: number;
}

/** Round a share half-up to four decimals; an empty bucket reads zero. */
function rate(count: number, total: number): number {
  return total === 0 ? 0 : Math.round((count / total) * 10_000) / 10_000;
}

/**
 * The row count behind a set of counts: every status summed.
 *
 * The sum is over the counts object rather than a list of keys, so a status
 * added to {@link DispatchCounts} joins the total instead of being dropped.
 *
 * @param counts - A window's or a bucket's per-status counts.
 * @returns The number of rows those counts describe.
 */
export function dispatchCountTotal(counts: Readonly<DispatchCounts>): number {
  return Object.values(counts).reduce((sum, count) => sum + count, 0);
}

/**
 * Turn one bucket's counts into §9.5's sent/delivered/bounce/skip rates.
 *
 * The denominator is every row in the bucket — queued, failed and deferred
 * included — so a rate is a share of every attempt, never a share of sends.
 *
 * @param counts - The bucket's per-status counts.
 * @returns The four rates, rounded half-up to four decimals.
 */
export function dispatchSummaryRates(counts: Readonly<DispatchCounts>): DispatchRates {
  const total = dispatchCountTotal(counts);
  return {
    sent: rate(counts.sent, total),
    delivered: rate(counts.delivered, total),
    bounce: rate(counts.bounced, total),
    skip: rate(counts.skipped, total),
  };
}

/** A query value counts as absent when it is empty or whitespace only. */
function isBlank(value: string): boolean {
  return value.trim() === "";
}

/** Refuse an unusable query value with §0.6's `validation_failed` shape. */
function refuse(field: string): never {
  throw appError("validation_failed", { details: { fields: [field] } });
}

/** Parse a 24-hex query value into the `ObjectId` the ledger is keyed on. */
function parseObjectId(value: string, field: string): ObjectId {
  if (!/^[0-9a-f]{24}$/i.test(value)) {
    refuse(field);
  }
  return new ObjectId(value);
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
 * Build the Mongo filter `GET /admin/notification-dispatches` runs.
 *
 * Emits only {@link DISPATCH_FILTER_FIELDS} keys. A blank value and an unknown
 * parameter are ignored, never carried into the filter. A `skipReason` query
 * implies no `status`: quiet-hours deferral stores `status: "deferred"`, so an
 * implied `status: "skipped"` would hide those rows.
 *
 * @param params - The route's search parameters.
 * @returns The filter document.
 * @throws {AppError} `validation_failed` (422), naming the unusable field.
 */
export function buildDispatchFilter(params: URLSearchParams): Document {
  const filter: Document = {};

  const userId = params.get("userId");
  if (userId !== null && !isBlank(userId)) {
    filter.userId = parseObjectId(userId, "userId");
  }

  const typeKey = params.get("typeKey");
  if (typeKey !== null && !isBlank(typeKey)) {
    filter.typeKey = typeKey;
  }

  const channel = params.get("channel");
  if (channel !== null && !isBlank(channel)) {
    filter.channel = channel;
  }

  const status = params.get("status");
  if (status !== null && !isBlank(status)) {
    if (!(DISPATCH_STATUSES as readonly string[]).includes(status)) {
      refuse("status");
    }
    filter.status = status;
  }

  const skipReason = params.get("skipReason");
  if (skipReason !== null && !isBlank(skipReason)) {
    if (!SKIP_REASONS.includes(skipReason)) {
      refuse("skipReason");
    }
    filter.skipReason = skipReason;
  }

  const eventId = params.get("eventId");
  if (eventId !== null && !isBlank(eventId)) {
    filter.eventId = parseObjectId(eventId, "eventId");
  }

  const from = params.get("from");
  const to = params.get("to");
  const range: Document = {};
  if (from !== null && !isBlank(from)) {
    range.$gte = parseInstant(from, "from");
  }
  if (to !== null && !isBlank(to)) {
    range.$lte = parseInstant(to, "to");
  }
  if (Object.keys(range).length > 0) {
    filter.queuedAt = range;
  }

  return filter;
}

/**
 * Project the first six characters of a stored contact digest.
 *
 * A dispatch row stores the bare digest while a suppression row stores
 * `"sha256:" + digest` (§19.6), so the scheme is stripped first — otherwise
 * every suppression prefix would read `"sha25"`.
 *
 * @param hash - The stored digest, or nothing.
 * @returns Six characters of the digest, or `null`.
 */
export function contactHashPrefix(hash: string | null): string | null {
  if (typeof hash !== "string") {
    return null;
  }
  const digest = hash.startsWith("sha256:") ? hash.slice("sha256:".length) : hash;
  return digest.slice(0, 6);
}
