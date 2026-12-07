import type { Db } from "mongodb";
import { ObjectId as ObjectIdValue } from "mongodb";

import { dateKeySchema } from "@openpic/contracts";

import {
  PLATFORM_ANALYTICS_METRICS,
  type PlatformMetric,
  type PlatformMetricCounts,
} from "@/server/analytics/platform-metrics";
import type { AnalyticsMetrics } from "@/server/analytics/totals";
import { COLLECTIONS } from "@/server/db/collections";
import { getDb } from "@/server/db/mongo";
import { defineCronJob, type CronJob, type CronRunOutcome } from "@/server/jobs/cron-job";
import { platformRepo } from "@/server/repos";
import type { Clock } from "@/server/runtime/clock";
import type { Logger } from "@/server/logging";

/**
 * `analytics-rollup` — the nightly `analyticsDaily` writer (OP-139, contract
 * §10.2, §4.5; schema §20.1; ADR-0918, ADR-0919).
 *
 * `GET /tenants/{tenantId}/analytics` reads **only** `analyticsDaily`
 * (ADR-0642), so this job is the whole writer of the dashboard's numbers: one
 * row per `{ scope, dateKey }` for the `tenant`, `event` and `platform` scopes,
 * upserted on `{ "scope.kind", "scope.id", dateKey }` so a rerun of the same day
 * rewrites the same documents instead of appending.
 *
 * Each row carries the twelve §20.1 counters in `metrics` and, beside them, the
 * twenty-nine platform counters in `platformMetrics` — the vocabulary the admin
 * dashboard reads (OP-152, ADR-1023). The two blocks stay separate because
 * OP-139's suite pins `metrics` to exactly the twelve keys, and a tenant row
 * keeps both so `top-tenants` can rank a tenant by any platform metric.
 *
 * The day is the **Asia/Kolkata** calendar day (a fixed `+05:30`): a UTC day
 * would cut a Bangalore evening in half. `?date=YYYY-MM-DD` re-runs any day;
 * absent, the run rolls up the IST day that just closed, so the 02:00 run never
 * rolls up the two hours of the day it is standing in (ADR-0918 §A5).
 */

/** The zone every tenant's calendar day is bucketed in (contract §10.2). */
export const ROLLUP_TIME_ZONE = "Asia/Kolkata";

/**
 * The Better Auth session collection, read for `usersActive`.
 *
 * The address is the one `@/server/me/sessions` and the account-purge job use;
 * it is repeated here rather than imported so the job keeps no dependency on a
 * request-serving module.
 */
const AUTH_SESSION_COLLECTION = "session";

/** The calendar parts of one instant, in one time zone. */
interface ZonedParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}

/**
 * Read one instant's wall-clock parts in a time zone.
 *
 * @param instant - The instant to read (never mutated).
 * @param timeZone - The IANA zone to read it in.
 * @returns The zone's own year, month, day, hour, minute and second.
 */
function zonedParts(instant: Date, timeZone: string): ZonedParts {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(instant);

  const read = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((part) => part.type === type)?.value ?? "0");

  return {
    year: read("year"),
    month: read("month"),
    day: read("day"),
    hour: read("hour"),
    minute: read("minute"),
    second: read("second"),
  };
}

/** Pad a calendar field to its two-digit form. */
function pad(value: number, width = 2): string {
  return String(value).padStart(width, "0");
}

/**
 * The `YYYY-MM-DD` calendar day an instant falls in, in a time zone.
 *
 * @param instant - The instant to bucket (read only).
 * @param timeZone - The IANA zone whose calendar day is wanted.
 * @returns The day key, e.g. `"2026-11-18"`.
 */
export function dateKeyInTimeZone(instant: Date, timeZone: string): string {
  const parts = zonedParts(instant, timeZone);
  return `${pad(parts.year, 4)}-${pad(parts.month)}-${pad(parts.day)}`;
}

/** Split a `YYYY-MM-DD` key into its numbers, refusing a malformed one. */
function parseDateKey(dateKey: string): { year: number; month: number; day: number } {
  if (!dateKeySchema.safeParse(dateKey).success) {
    throw new RangeError(`invalid date key "${dateKey}": expected YYYY-MM-DD`);
  }
  const [year, month, day] = dateKey.split("-").map(Number);
  return { year: year ?? 0, month: month ?? 0, day: day ?? 0 };
}

/** The zone's offset from UTC at one instant, in milliseconds. */
function zoneOffsetMs(instant: Date, timeZone: string): number {
  const parts = zonedParts(instant, timeZone);
  const asUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second
  );
  // The formatter answers whole seconds; comparing at that precision keeps the
  // offset exact for every zone whose offset is a whole number of minutes.
  return asUtc - Math.floor(instant.getTime() / 1000) * 1000;
}

/** The UTC instant of local midnight on one calendar day, in a zone. */
function startOfDayUtc(dateKey: string, timeZone: string): Date {
  const { year, month, day } = parseDateKey(dateKey);
  const target = Date.UTC(year, month - 1, day);
  let guess = target;
  // Two passes: the first lands near midnight, the second re-reads the offset
  // at the instant it points at (a DST transition changes it once).
  for (let pass = 0; pass < 2; pass += 1) {
    guess = target - zoneOffsetMs(new Date(guess), timeZone);
  }
  return new Date(guess);
}

/** The day key one calendar day after the given key. */
function nextDateKey(dateKey: string): string {
  const { year, month, day } = parseDateKey(dateKey);
  return new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
}

/** The day key one calendar day before the given key. */
function previousDateKey(dateKey: string): string {
  const { year, month, day } = parseDateKey(dateKey);
  return new Date(Date.UTC(year, month - 1, day - 1)).toISOString().slice(0, 10);
}

/**
 * The half-open UTC window `[start, end)` of one calendar day in a time zone.
 *
 * @param dateKey - The day key (`YYYY-MM-DD`).
 * @param timeZone - The IANA zone the day belongs to.
 * @returns The window's start (inclusive) and end (exclusive), as UTC instants.
 */
export function dayWindowUtc(dateKey: string, timeZone: string): { start: Date; end: Date } {
  return {
    start: startOfDayUtc(dateKey, timeZone),
    end: startOfDayUtc(nextDateKey(dateKey), timeZone),
  };
}

/** The twelve §20.1 counters, every one at zero. */
function emptyMetrics(): AnalyticsMetrics {
  return {
    eventsCreated: 0,
    imagesUploaded: 0,
    imagesProcessed: 0,
    imagesFailed: 0,
    selfiesUploaded: 0,
    matchesCreated: 0,
    uniqueAttendees: 0,
    storageBytesAdded: 0,
    downloads: 0,
    notificationsSent: 0,
    revenueMinor: 0,
    p95ProcessingMs: 0,
  };
}

/** One stored `event_images` row, as far as the rollup reads it. */
interface EventImageRow {
  readonly tenantId?: unknown;
  readonly eventId?: unknown;
  readonly processing?: { readonly status?: unknown };
}

/** One stored `selfies` row, as far as the rollup reads it. */
interface SelfieRow {
  readonly tenantId?: unknown;
  readonly eventId?: unknown;
  readonly profileId?: unknown;
}

/** One stored `face_matches` row, as far as the rollup reads it. */
interface FaceMatchRow {
  readonly profileId?: unknown;
}

/** One stored `attendee_event_profiles` row, as far as the rollup reads it. */
interface AttendeeProfileRow {
  readonly _id?: unknown;
  readonly tenantId?: unknown;
  readonly eventId?: unknown;
}

/** One stored `notification_dispatches` row, as far as the rollup reads it. */
interface DispatchRow {
  readonly tenantId?: unknown;
  readonly eventId?: unknown;
  readonly channel?: unknown;
  readonly status?: unknown;
}

/** One stored `domain_events` row, as far as the rollup reads it. */
interface DomainEventRow {
  readonly tenantId?: unknown;
  readonly subjectRef?: { readonly kind?: unknown; readonly id?: unknown };
}

/** One stored `billing_transactions` row, as far as the rollup reads it. */
interface BillingTransactionRow {
  readonly tenantId?: unknown;
  readonly kind?: unknown;
  readonly amountMinor?: unknown;
}

/** One stored `events` row, as far as the rollup reads it. */
interface EventRow {
  readonly tenantId?: unknown;
  readonly startAt?: unknown;
  readonly endAt?: unknown;
}

/** One stored `userProfiles` row, as far as the rollup reads it. */
interface UserProfileRow {
  readonly primaryTenantId?: unknown;
}

/** One stored `session` row, as far as the rollup reads it. */
interface SessionRow {
  readonly userId?: unknown;
}

/** One scope's counters: the shipped twelve beside the platform twenty-nine. */
interface ScopeTotals {
  readonly metrics: AnalyticsMetrics;
  readonly platformMetrics: Map<PlatformMetric, number>;
}

/** The metric counters rolled up so far, keyed by scope. */
interface RollupTotals {
  readonly tenants: Map<string, ScopeTotals>;
  readonly events: Map<string, ScopeTotals>;
  readonly platform: ScopeTotals;
  scanned: number;
}

/**
 * The platform counters each notification channel names, so a channel value is
 * mapped by one total lookup instead of twelve string comparisons.
 */
const CHANNEL_METRICS: ReadonlyMap<
  string,
  {
    readonly sent: PlatformMetric;
    readonly delivered: PlatformMetric;
    readonly bounced: PlatformMetric;
  }
> = new Map([
  [
    "in_app",
    {
      sent: "notificationsSentInApp",
      delivered: "notificationsDeliveredInApp",
      bounced: "notificationsBouncedInApp",
    },
  ],
  [
    "email",
    {
      sent: "notificationsSentEmail",
      delivered: "notificationsDeliveredEmail",
      bounced: "notificationsBouncedEmail",
    },
  ],
  [
    "sms",
    {
      sent: "notificationsSentSms",
      delivered: "notificationsDeliveredSms",
      bounced: "notificationsBouncedSms",
    },
  ],
  [
    "whatsapp",
    {
      sent: "notificationsSentWhatsapp",
      delivered: "notificationsDeliveredWhatsapp",
      bounced: "notificationsBouncedWhatsapp",
    },
  ],
]);

/** The hex form of an id-shaped value, or `null`. */
function hexOf(value: unknown): string | null {
  if (value instanceof ObjectIdValue) {
    return value.toHexString();
  }
  return typeof value === "string" && /^[0-9a-f]{24}$/i.test(value) ? value.toLowerCase() : null;
}

/** The counters of a scope, created on first use. */
function scopeOf(map: Map<string, ScopeTotals>, key: string): ScopeTotals {
  const existing = map.get(key);
  if (existing !== undefined) {
    return existing;
  }
  const created: ScopeTotals = { metrics: emptyMetrics(), platformMetrics: new Map() };
  map.set(key, created);
  return created;
}

/** Add `by` to one platform counter of one scope. */
function bump(scope: ScopeTotals, metric: PlatformMetric, by = 1): void {
  scope.platformMetrics.set(metric, (scope.platformMetrics.get(metric) ?? 0) + by);
}

/** Render a scope's platform counters as the stored block. */
function platformRecord(scope: ScopeTotals): PlatformMetricCounts {
  return Object.fromEntries(
    PLATFORM_ANALYTICS_METRICS.map((metric) => [metric, scope.platformMetrics.get(metric) ?? 0])
  ) as PlatformMetricCounts;
}

/**
 * Apply one row's contribution to its tenant, its event and the platform.
 *
 * @param totals - The bucket being filled.
 * @param tenantKey - The row's tenant, or `null` when it carries none.
 * @param eventKey - The row's event, or `null` when it carries none.
 * @param apply - The increments the row contributes, written against a scope.
 */
function applyScopes(
  totals: RollupTotals,
  tenantKey: string | null,
  eventKey: string | null,
  apply: (scope: ScopeTotals) => void
): void {
  if (tenantKey !== null) {
    apply(scopeOf(totals.tenants, tenantKey));
  }
  if (eventKey !== null) {
    apply(scopeOf(totals.events, eventKey));
  }
  apply(totals.platform);
}

/**
 * Apply one row's contribution and count it as examined.
 *
 * @param totals - The bucket being filled.
 * @param tenantKey - The row's tenant, or `null` when it carries none.
 * @param eventKey - The row's event, or `null` when it carries none.
 * @param apply - The increments the row contributes.
 */
function countRow(
  totals: RollupTotals,
  tenantKey: string | null,
  eventKey: string | null,
  apply: (scope: ScopeTotals) => void
): void {
  applyScopes(totals, tenantKey, eventKey, apply);
  totals.scanned += 1;
}

/** Scope rows per `bulkWrite`; a busier day is written in several chunks. */
const WRITE_BATCH_SIZE = 1_000;

/** Options for one rollup invocation. */
interface RollupRunOptions {
  /** The database handle. */
  readonly db: Db;
  /** The clock the run's day key and `computedAt` come from. */
  readonly clock: Clock;
  /** The logger the run's summary is written through. */
  readonly logger: Logger;
  /** The explicit `YYYY-MM-DD` day to re-run, or `undefined` for the closed day. */
  readonly date?: string | undefined;
}

/**
 * Roll one day's activity into `analyticsDaily`.
 *
 * @param options - The database, clock, logger and optional explicit day.
 * @returns The §10.2 run outcome.
 */
export async function analyticsRollup(options: RollupRunOptions): Promise<CronRunOutcome> {
  const { db, clock, logger } = options;
  // The rollup is platform-scope by nature: it reads every tenant's day. The
  // handle is aliased exactly as the shipped cross-tenant sweeps do
  // (ADR-0919 §8).
  const platform = platformRepo(db);
  const dateKey = options.date ?? previousDateKey(dateKeyInTimeZone(clock.now(), ROLLUP_TIME_ZONE));
  const { start, end } = dayWindowUtc(dateKey, ROLLUP_TIME_ZONE);
  const inWindow = { $gte: start, $lt: end };

  const totals: RollupTotals = {
    tenants: new Map(),
    events: new Map(),
    platform: { metrics: emptyMetrics(), platformMetrics: new Map() },
    scanned: 0,
  };

  const created = (await platform
    .collection(COLLECTIONS.domainEvents)
    .find(
      { eventKey: "event.created", occurredAt: inWindow },
      { projection: { tenantId: 1, subjectRef: 1 } }
    )
    .toArray()) as unknown as DomainEventRow[];
  for (const row of created) {
    const eventKey = row.subjectRef?.kind === "event" ? hexOf(row.subjectRef.id) : null;
    countRow(totals, hexOf(row.tenantId), eventKey, (scope) => {
      scope.metrics.eventsCreated += 1;
      bump(scope, "eventsCreated");
    });
  }

  // An event "went live" on the day its window opened and "ended" on the day it
  // closed, both read from the event's own timetable rather than a status
  // change (the sweep is what moves the status, and it may run late).
  const eventRows = (await platform
    .collection(COLLECTIONS.events)
    .find(
      { $or: [{ startAt: inWindow }, { endAt: inWindow }] },
      { projection: { tenantId: 1, startAt: 1, endAt: 1 } }
    )
    .toArray()) as unknown as EventRow[];
  const insideWindow = (value: unknown): boolean =>
    value instanceof Date && value.getTime() >= start.getTime() && value.getTime() < end.getTime();
  for (const row of eventRows) {
    const tenantKey = hexOf(row.tenantId);
    if (insideWindow(row.startAt)) {
      applyScopes(totals, tenantKey, null, (scope) => {
        bump(scope, "eventsWentLive");
      });
    }
    if (insideWindow(row.endAt)) {
      applyScopes(totals, tenantKey, null, (scope) => {
        bump(scope, "eventsEnded");
      });
    }
  }

  const images = (await platform
    .collection(COLLECTIONS.eventImages)
    .find({ createdAt: inWindow }, { projection: { tenantId: 1, eventId: 1, processing: 1 } })
    .toArray()) as unknown as EventImageRow[];
  for (const row of images) {
    const tenantKey = hexOf(row.tenantId);
    const eventKey = hexOf(row.eventId);
    countRow(totals, tenantKey, eventKey, (scope) => {
      scope.metrics.imagesUploaded += 1;
      bump(scope, "imagesUploaded");
    });
    if (row.processing?.status === "processed") {
      countRow(totals, tenantKey, eventKey, (scope) => {
        scope.metrics.imagesProcessed += 1;
        bump(scope, "imagesProcessed");
      });
    }
    if (row.processing?.status === "failed") {
      countRow(totals, tenantKey, eventKey, (scope) => {
        scope.metrics.imagesFailed += 1;
        bump(scope, "imagesFailed");
      });
    }
  }

  const selfies = (await platform
    .collection(COLLECTIONS.selfies)
    .find({ createdAt: inWindow }, { projection: { tenantId: 1, eventId: 1, profileId: 1 } })
    .toArray()) as unknown as SelfieRow[];
  for (const row of selfies) {
    countRow(totals, hexOf(row.tenantId), hexOf(row.eventId), (scope) => {
      scope.metrics.selfiesUploaded += 1;
      bump(scope, "selfiesSubmitted");
    });
  }

  // A match row carries only its profile, so the tenant and event it belongs to
  // are read from that profile — one lookup for the whole day's profiles.
  const matches = (await platform
    .collection(COLLECTIONS.faceMatches)
    .find({ createdAt: inWindow }, { projection: { profileId: 1 } })
    .toArray()) as unknown as FaceMatchRow[];
  const profileIds = matches
    .map((row) => row.profileId)
    .filter((id): id is ObjectIdValue => id instanceof ObjectIdValue);
  const profiles =
    profileIds.length === 0
      ? []
      : ((await platform
          .collection(COLLECTIONS.attendeeEventProfiles)
          .find({ _id: { $in: profileIds } }, { projection: { _id: 1, tenantId: 1, eventId: 1 } })
          .toArray()) as unknown as AttendeeProfileRow[]);
  const owners = new Map<string, AttendeeProfileRow>();
  for (const profile of profiles) {
    const id = hexOf(profile._id);
    if (id !== null) {
      owners.set(id, profile);
    }
  }
  const matchedProfiles = new Set<string>();
  for (const row of matches) {
    const profileId = hexOf(row.profileId);
    if (profileId !== null) {
      matchedProfiles.add(profileId);
    }
    const owner = owners.get(profileId ?? "");
    countRow(totals, hexOf(owner?.tenantId), hexOf(owner?.eventId), (scope) => {
      scope.metrics.matchesCreated += 1;
      bump(scope, "matchesCreated");
    });
  }

  // A selfie is "matched" when its own profile has a match row from the same
  // day, and "no match" otherwise. Matching runs asynchronously, so a selfie
  // submitted seconds before midnight can be counted unmatched today; the daily
  // rollup has no later day to revise, and that is the reading it stores.
  for (const row of selfies) {
    const matched = matchedProfiles.has(hexOf(row.profileId) ?? "");
    applyScopes(totals, hexOf(row.tenantId), hexOf(row.eventId), (scope) => {
      bump(scope, matched ? "selfiesMatched" : "selfiesNoMatch");
    });
  }

  const dispatches = (await platform
    .collection(COLLECTIONS.dispatches)
    .find(
      { createdAt: inWindow, status: "sent" },
      { projection: { tenantId: 1, eventId: 1, channel: 1 } }
    )
    .toArray()) as unknown as DispatchRow[];
  for (const row of dispatches) {
    const sentMetric = CHANNEL_METRICS.get(String(row.channel))?.sent;
    countRow(totals, hexOf(row.tenantId), hexOf(row.eventId), (scope) => {
      scope.metrics.notificationsSent += 1;
      if (sentMetric !== undefined) {
        bump(scope, sentMetric);
      }
    });
  }

  // A delivery or a bounce is a receipt, recorded on the day it happened rather
  // than on the day the message was queued.
  const receipts = (await platform
    .collection(COLLECTIONS.dispatches)
    .find(
      {
        $or: [
          { status: "delivered", deliveredAt: inWindow },
          { status: "bounced", failedAt: inWindow },
        ],
      },
      { projection: { channel: 1, status: 1 } }
    )
    .toArray()) as unknown as DispatchRow[];
  for (const row of receipts) {
    const metrics = CHANNEL_METRICS.get(String(row.channel));
    if (metrics === undefined) {
      continue;
    }
    if (row.status === "delivered") {
      bump(totals.platform, metrics.delivered);
    } else if (row.status === "bounced") {
      bump(totals.platform, metrics.bounced);
    }
  }

  // The day's settled revenue. A ledger row names no event, so revenue lands on
  // its tenant and the platform only (ADR-0924 §1).
  const settled = (await platform
    .collection(COLLECTIONS.billingTransactions)
    .find(
      { status: "succeeded", currency: "INR", occurredAt: inWindow },
      { projection: { tenantId: 1, kind: 1, amountMinor: 1 } }
    )
    .toArray()) as unknown as BillingTransactionRow[];
  for (const row of settled) {
    const amountMinor = row.amountMinor;
    if (typeof amountMinor !== "number" || !Number.isFinite(amountMinor)) {
      continue;
    }
    countRow(totals, hexOf(row.tenantId), null, (scope) => {
      scope.metrics.revenueMinor += amountMinor;
      bump(
        scope,
        row.kind === "refund" ? "revenueRefundedMinor" : "revenueCollectedMinor",
        amountMinor
      );
    });
  }

  // The day's accounts. A sign-up is a profile created that day, "completed" is
  // the instant the profile finished its contact step, "attendee-only" is a
  // profile with no workspace, and an active user is a distinct user whose
  // session was alive that day (summed across days, so a returning user counts
  // once per day — ADR-1023 §D2).
  const signUps = (await platform
    .collection(COLLECTIONS.userProfiles)
    .find({ createdAt: inWindow }, { projection: { primaryTenantId: 1 } })
    .toArray()) as unknown as UserProfileRow[];
  bump(totals.platform, "usersSignUps", signUps.length);
  bump(
    totals.platform,
    "usersAttendeeOnly",
    signUps.filter((row) => row.primaryTenantId === null || row.primaryTenantId === undefined)
      .length
  );
  bump(
    totals.platform,
    "usersCompleted",
    await platform
      .collection(COLLECTIONS.userProfiles)
      .countDocuments({ accountCompletedAt: inWindow })
  );
  const sessions = (await platform
    .collection(AUTH_SESSION_COLLECTION)
    .find({ updatedAt: inWindow }, { projection: { userId: 1 } })
    .toArray()) as unknown as SessionRow[];
  const activeUsers = new Set<string>();
  for (const row of sessions) {
    const userId = hexOf(row.userId);
    if (userId !== null) {
      activeUsers.add(userId);
    }
  }
  bump(totals.platform, "usersActive", activeUsers.size);
  bump(
    totals.platform,
    "tenantsNew",
    await platform.collection(COLLECTIONS.tenants).countDocuments({ createdAt: inWindow })
  );

  const computedAt = clock.now();
  const scopeWrites: {
    readonly kind: "tenant" | "event" | "platform";
    readonly id: ObjectIdValue | null;
    readonly totals: ScopeTotals;
  }[] = [
    ...[...totals.tenants].map(([tenantId, scope]) => ({
      kind: "tenant" as const,
      id: new ObjectIdValue(tenantId),
      totals: scope,
    })),
    ...[...totals.events].map(([eventId, scope]) => ({
      kind: "event" as const,
      id: new ObjectIdValue(eventId),
      totals: scope,
    })),
  ];
  // A6: the platform row exists only when the day has activity — a synthetic
  // all-zero row is indistinguishable from "the job did not run". A day whose
  // only activity is platform-level (sign-ups, new workspaces) is activity too.
  if (totals.scanned > 0 || totals.platform.platformMetrics.size > 0) {
    scopeWrites.push({ kind: "platform", id: null, totals: totals.platform });
  }

  // One `bulkWrite` per chunk: a day costs `ceil(scopes / 1_000)` round trips
  // instead of one per scope (ADR-0919 §8, closed by ADR-0928).
  let affected = 0;
  for (let offset = 0; offset < scopeWrites.length; offset += WRITE_BATCH_SIZE) {
    const chunk = scopeWrites.slice(offset, offset + WRITE_BATCH_SIZE);
    await platformRepo(db)
      .collection(COLLECTIONS.analyticsDaily)
      .bulkWrite(
        chunk.map(({ kind, id, totals: scope }) => ({
          updateOne: {
            filter: { "scope.kind": kind, "scope.id": id, dateKey },
            update: {
              $set: {
                metrics: scope.metrics,
                platformMetrics: platformRecord(scope),
                computedAt,
              },
            },
            upsert: true,
          },
        }))
      );
    affected += chunk.length;
  }

  logger.info("analytics rollup completed", {
    event: "analytics.rollup.completed",
    dateKey,
    scanned: totals.scanned,
    affected,
  });

  return {
    scanned: totals.scanned,
    affected,
    skipped: 0,
    errors: 0,
    hasMore: false,
    details: { dateKey },
  };
}

/**
 * `analytics-rollup` — daily 02:00 IST (contract §10.2; ADR-0918).
 *
 * The day window is the work bound (the table's default limit is _all_), so
 * `?limit=` does not narrow this job.
 */
export const analyticsRollupJob: CronJob = defineCronJob({
  name: "analytics-rollup",
  defaultLimit: 1,
  maxLimit: 1,
  run: ({ clock, logger, date }) =>
    analyticsRollup({ db: getDb(), clock, logger, ...(date === undefined ? {} : { date }) }),
});
