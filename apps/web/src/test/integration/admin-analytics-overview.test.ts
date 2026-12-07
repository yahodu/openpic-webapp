import { Collection } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { findForbiddenFields } from "@openpic/contracts";

import { GET as getOverview } from "@/app/api/v1/admin/analytics/overview/route";
import { GET as getSeries } from "@/app/api/v1/admin/analytics/series/route";
import { COLLECTIONS } from "@/server/db/collections";

import { makeIdentity, startTestApp, type TestApp } from "../helpers/authed-app";
import { adminRequest, signInPlatformAdmin } from "../helpers/admin-session";
import { expectContractResponse } from "../helpers/contract-response";
import {
  PLATFORM_METRIC_KEYS,
  makePlatformDailyRow,
  makeSubscriptionRevenueRow,
} from "../factories/platform-analytics";

/**
 * I1/I3/I4/I5/I6 — `GET /api/v1/admin/analytics/overview` (OP-152, contract
 * §9.11, schema §20.1).
 *
 * The overview is the platform dashboard's first paint: totals for the requested
 * window plus the delta against the window immediately before it. Four
 * properties are pinned here, and each one is a way the dashboard can lie:
 *
 *   - **I1** every total is the sum of the stored rollup days — not a
 *     request-time aggregation over `events`/`event_images`/`billing_transactions`
 *     (I5 proves the reads), and not a number that drifts from the series the
 *     same rollup serves.
 *   - **I3** a 400-day window is `422 range_too_large` (the shipped
 *     `validateAnalyticsRange` bound is 366 inclusive days).
 *   - **I4** §9.1's admin label: `401` anonymous, `403 forbidden` for a client,
 *     `403 admin_2fa_required` for an admin without a second factor, `200` only
 *     for an admin whose session passed it.
 *   - **I5** only `analyticsDaily` and `subscriptions` are read. The failure this
 *     prevents is a "quick" `aggregate` over `event_images` that makes the
 *     dashboard's latency grow with the largest tenant's image count.
 *   - **I6** nothing in the body is a §0.15 never-return field (no `_id`, no
 *     contact, no face vector) under the **admin** profile.
 *
 * ## Response shape this spec pins
 *
 * ```json
 * {
 *   "from": "2026-01-01",
 *   "to": "2026-02-09",
 *   "previous": { "from": "2025-11-22", "to": "2025-12-31" },
 *   "currency": "INR",
 *   "metrics": {
 *     "usersSignUps": { "current": 820, "previous": 0, "deltaPercent": null }
 *   },
 *   "revenue": { "mrrMinor": 466558, "pastDueCohort": 1 },
 *   "tenants": { "byPlan": { "professional": 3 }, "byStatus": { "active": 2 } },
 *   "computedAt": "2026-12-06T00:00:00.000Z",
 *   "note": "Rolled up nightly. Today's figures are partial."
 * }
 * ```
 *
 * Every one of the twenty-nine metric keys is **always** present — a day with
 * no stored row contributes zero — so the client never has to distinguish
 * "missing" from "zero".
 *
 * ## Assumptions (ADR-1023)
 *
 * - A1 — the previous window has the same inclusive length and ends the day
 *   before `from`.
 * - A2 — MRR is read from `subscriptions` (the sold `amountMinor`
 *   denormalised on the row) and the cohort distributions are counts of those
 *   rows; a tenant with no row is in neither map.
 * - A3 — money is integer minor units with a `currency` beside it.
 */

/** The note the platform reads carry while today's rollup is still pending. */
const PARTIAL_TODAY_NOTE = "Rolled up nightly. Today's figures are partial.";

/** The §0.6 failure envelope, as these cases read it. */
interface ErrorBody {
  readonly error: {
    readonly code: string;
    readonly details?: {
      readonly requiredRole?: string;
      readonly setupUrl?: string;
      readonly maxDays?: number;
    };
  };
}

/** One metric's served comparison. */
interface MetricComparison {
  readonly current: number;
  readonly previous: number;
  readonly deltaPercent: number | null;
}

/** The overview body, as far as this spec reads it. */
interface OverviewBody {
  readonly from: string;
  readonly to: string;
  readonly previous: { readonly from: string; readonly to: string };
  readonly currency: string;
  readonly metrics: Record<string, MetricComparison>;
  readonly revenue: { readonly mrrMinor: number; readonly pastDueCohort: number };
  readonly tenants: {
    readonly byPlan: Record<string, number>;
    readonly byStatus: Record<string, number>;
  };
  readonly computedAt: string;
  readonly note: string;
}

/** The series body, as far as this spec reads it. */
interface SeriesBody {
  readonly metric: string;
  readonly series: ReadonlyArray<{ readonly dateKey: string; readonly value: number }>;
}

let app: TestApp;

beforeAll(async () => {
  app = await startTestApp({ prefix: "op152-overview" });
}, 120_000);

afterAll(async () => {
  await app.cleanup();
});

beforeEach(async () => {
  await Promise.all(
    [COLLECTIONS.analyticsDaily, COLLECTIONS.subscriptions].map((name) =>
      app.db.collection(name).deleteMany({})
    )
  );
});

/** The `YYYY-MM-DD` day key `offset` days after `start`. */
function dayKeyAfter(start: string, offset: number): string {
  const base = Date.parse(`${start}T00:00:00.000Z`);
  return new Date(base + offset * 86_400_000).toISOString().slice(0, 10);
}

/** Insert one platform-scope `analyticsDaily` row per day. */
async function seedPlatformDays(input: {
  readonly from: string;
  readonly days: number;
  readonly metricsFor: (dayIndex: number) => Record<string, number>;
}): Promise<void> {
  const rows = Array.from({ length: input.days }, (_unused, index) =>
    makePlatformDailyRow({
      dateKey: dayKeyAfter(input.from, index),
      metrics: input.metricsFor(index + 1),
    })
  );
  await app.db.collection(COLLECTIONS.analyticsDaily).insertMany(rows.map((row) => ({ ...row })));
}

/** Read the overview as the given caller. */
function readOverview(path: string, cookie?: string): Promise<Response> {
  return getOverview(
    adminRequest(path, { method: "GET", ...(cookie === undefined ? {} : { cookie }) })
  );
}

/** Read a series as the given caller. */
function readSeries(path: string, cookie: string): Promise<Response> {
  return getSeries(adminRequest(path, { method: "GET", cookie }));
}

/**
 * The metric block where metric `j` is worth `weight(j) * dayIndex`.
 *
 * Distinct weights keep a swapped or dropped metric from coinciding with its
 * neighbour's total, so the sum assertion cannot pass by accident.
 *
 * @param weights - The per-metric weight, by index in {@link PLATFORM_METRIC_KEYS}.
 * @returns A complete metrics block for one day.
 */
function weightedMetrics(weights: (index: number) => number): Record<string, number> {
  return Object.fromEntries(PLATFORM_METRIC_KEYS.map((key, index) => [key, weights(index)]));
}

/**
 * The comparison the overview must answer for every metric.
 *
 * @param valueOf - The expected comparison, by metric index.
 * @returns A complete `metrics` block.
 */
function expectedComparisons(
  valueOf: (index: number) => MetricComparison
): Record<string, MetricComparison> {
  return Object.fromEntries(PLATFORM_METRIC_KEYS.map((key, index) => [key, valueOf(index)]));
}

describe("I1 — the overview totals are the sum of the stored rollup days", () => {
  it("I1: sums all twenty-nine metrics over forty seeded days", async () => {
    const admin = await signInPlatformAdmin(app, "op152-i1-sum");
    // Metric j gets weight j+1 every day, so a swapped or dropped metric in the
    // response cannot coincide with its neighbour's total.
    await seedPlatformDays({
      from: "2026-01-01",
      days: 40,
      metricsFor: (day) => weightedMetrics((index) => (index + 1) * day),
    });

    const response = await readOverview(
      "/api/v1/admin/analytics/overview?from=2026-01-01&to=2026-02-09",
      admin.cookie
    );
    const body = (await response.json()) as OverviewBody;
    expect(response.status).toBe(200);

    expect(body.metrics).toEqual(
      expectedComparisons((index) => ({
        current: (index + 1) * 820,
        previous: 0,
        deltaPercent: null,
      }))
    );
  });

  it("I1: answers a total that a client can read without knowing the metric order", async () => {
    const admin = await signInPlatformAdmin(app, "op152-i1-spot");
    await seedPlatformDays({
      from: "2026-01-01",
      days: 40,
      metricsFor: (day) => weightedMetrics((index) => (index + 1) * day),
    });

    const response = await readOverview(
      "/api/v1/admin/analytics/overview?from=2026-01-01&to=2026-02-09",
      admin.cookie
    );
    const body = (await response.json()) as OverviewBody;

    expect(body.metrics.usersSignUps?.current).toBe(820);
    expect(body.metrics.matchesCreated?.current).toBe(12_300);
    expect(body.metrics.notificationsBouncedWhatsapp?.current).toBe(22_140);
    expect(body.metrics.revenueCollectedMinor?.current).toBe(22_960);
    expect(body.metrics.revenueRefundedMinor?.current).toBe(23_780);
  });

  it("I1: every one of the twenty-nine metric keys is present", async () => {
    const admin = await signInPlatformAdmin(app, "op152-i1-keys");
    await seedPlatformDays({ from: "2026-01-01", days: 2, metricsFor: () => ({}) });

    const response = await readOverview(
      "/api/v1/admin/analytics/overview?from=2026-01-01&to=2026-01-02",
      admin.cookie
    );
    const body = (await response.json()) as OverviewBody;

    expect(Object.keys(body.metrics).sort()).toEqual([...PLATFORM_METRIC_KEYS].sort());
    expect(body.from).toBe("2026-01-01");
    expect(body.to).toBe("2026-01-02");
    expect(body.currency).toBe("INR");
    expect(body.note).toBe(PARTIAL_TODAY_NOTE);
    expect(Number.isNaN(Date.parse(body.computedAt))).toBe(false);
  });

  it("I1: the overview's current total equals the sum of that metric's own series", async () => {
    const admin = await signInPlatformAdmin(app, "op152-i1-cross");
    await seedPlatformDays({
      from: "2026-01-01",
      days: 40,
      metricsFor: (day) => ({ usersSignUps: day }),
    });

    const overview = await readOverview(
      "/api/v1/admin/analytics/overview?from=2026-01-01&to=2026-02-09",
      admin.cookie
    );
    const overviewBody = (await overview.json()) as OverviewBody;

    const series = await readSeries(
      "/api/v1/admin/analytics/series?metric=usersSignUps&from=2026-01-01&to=2026-02-09&granularity=day",
      admin.cookie
    );
    const seriesBody = (await series.json()) as SeriesBody;

    const seriesTotal = seriesBody.series.reduce((total, point) => total + point.value, 0);
    expect(seriesBody.series).toHaveLength(40);
    expect(seriesTotal).toBe(820);
    expect(overviewBody.metrics.usersSignUps?.current).toBe(seriesTotal);
  });

  it("I1: an empty window answers every metric at zero, never 404", async () => {
    const admin = await signInPlatformAdmin(app, "op152-i1-empty");

    const response = await readOverview(
      "/api/v1/admin/analytics/overview?from=2026-01-01&to=2026-01-10",
      admin.cookie
    );
    const body = (await response.json()) as OverviewBody;

    expect(response.status).toBe(200);
    expect(body.metrics).toEqual(
      expectedComparisons(() => ({ current: 0, previous: 0, deltaPercent: null }))
    );
  });
});

describe("I1 — the previous window and its delta", () => {
  it("I1: places the previous window immediately before the requested one, at the same length", async () => {
    const admin = await signInPlatformAdmin(app, "op152-i1-previous");

    const response = await readOverview(
      "/api/v1/admin/analytics/overview?from=2026-01-01&to=2026-02-09",
      admin.cookie
    );
    const body = (await response.json()) as OverviewBody;

    expect(body.previous).toEqual({ from: "2025-11-22", to: "2025-12-31" });
  });

  it("I1: answers a twenty-percent rise when the previous window seeded 100 and the current 120", async () => {
    const admin = await signInPlatformAdmin(app, "op152-i1-delta");
    await seedPlatformDays({
      from: "2025-12-22",
      days: 10,
      metricsFor: () => ({ usersSignUps: 10 }),
    });
    await seedPlatformDays({
      from: "2026-01-01",
      days: 10,
      metricsFor: () => ({ usersSignUps: 12 }),
    });

    const response = await readOverview(
      "/api/v1/admin/analytics/overview?from=2026-01-01&to=2026-01-10",
      admin.cookie
    );
    const body = (await response.json()) as OverviewBody;

    expect(body.previous).toEqual({ from: "2025-12-22", to: "2025-12-31" });
    expect(body.metrics.usersSignUps).toEqual({
      current: 120,
      previous: 100,
      deltaPercent: 20,
    });
  });

  it("I1: leaves the delta null when the previous window is empty", async () => {
    const admin = await signInPlatformAdmin(app, "op152-i1-null-delta");
    await seedPlatformDays({
      from: "2026-01-01",
      days: 10,
      metricsFor: () => ({ usersSignUps: 12 }),
    });

    const response = await readOverview(
      "/api/v1/admin/analytics/overview?from=2026-01-01&to=2026-01-10",
      admin.cookie
    );
    const body = (await response.json()) as OverviewBody;

    expect(body.metrics.usersSignUps).toEqual({
      current: 120,
      previous: 0,
      deltaPercent: null,
    });
  });
});

describe("I1 — revenue and the tenant mixes come from subscriptions", () => {
  it("I1: answers MRR from active subscriptions, the past-due cohort and both mixes", async () => {
    const admin = await signInPlatformAdmin(app, "op152-i1-revenue");
    await app.db.collection(COLLECTIONS.subscriptions).insertMany([
      makeSubscriptionRevenueRow({
        tenantId: "64b000000000000000000001",
        status: "active",
        billingCycle: "monthly",
        amountMinor: 49_900,
      }),
      makeSubscriptionRevenueRow({
        tenantId: "64b000000000000000000002",
        status: "active",
        billingCycle: "yearly",
        amountMinor: 4_999_900,
      }),
      makeSubscriptionRevenueRow({
        tenantId: "64b000000000000000000003",
        status: "past_due",
        billingCycle: "monthly",
        amountMinor: 49_900,
      }),
      makeSubscriptionRevenueRow({
        tenantId: "64b000000000000000000004",
        status: "cancelled",
        billingCycle: "monthly",
        amountMinor: 49_900,
      }),
      makeSubscriptionRevenueRow({
        tenantId: "64b000000000000000000005",
        status: "downgraded",
        billingCycle: "monthly",
        amountMinor: 49_900,
      }),
    ]);

    const response = await readOverview(
      "/api/v1/admin/analytics/overview?from=2026-01-01&to=2026-01-10",
      admin.cookie
    );
    const body = (await response.json()) as OverviewBody;

    expect(body.revenue).toEqual({ mrrMinor: 466_558, pastDueCohort: 1 });
    expect(body.tenants.byStatus).toEqual({
      active: 2,
      past_due: 1,
      cancelled: 1,
      downgraded: 1,
    });
    expect(body.tenants.byPlan).toEqual({ professional: 4, free: 1 });
  });

  it("I1: answers zero MRR and empty mixes when no subscription exists", async () => {
    const admin = await signInPlatformAdmin(app, "op152-i1-no-subs");

    const response = await readOverview(
      "/api/v1/admin/analytics/overview?from=2026-01-01&to=2026-01-10",
      admin.cookie
    );
    const body = (await response.json()) as OverviewBody;

    expect(body.revenue).toEqual({ mrrMinor: 0, pastDueCohort: 0 });
    expect(body.tenants).toEqual({ byPlan: {}, byStatus: {} });
  });
});

describe("I3 — the range bound", () => {
  it("I3: refuses a 400-day window with 422 range_too_large naming the 366-day maximum", async () => {
    const admin = await signInPlatformAdmin(app, "op152-i3-overview");

    const response = await readOverview(
      "/api/v1/admin/analytics/overview?from=2025-01-01&to=2026-02-04",
      admin.cookie
    );
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(422);
    expectContractResponse(response, body);
    expect(body.error.code).toBe("range_too_large");
    expect(body.error.details?.maxDays).toBe(366);
  });

  it("I3: refuses the same 400-day window on the series endpoint", async () => {
    const admin = await signInPlatformAdmin(app, "op152-i3-series");

    const response = await readSeries(
      "/api/v1/admin/analytics/series?metric=usersSignUps&from=2025-01-01&to=2026-02-04",
      admin.cookie
    );
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(422);
    expect(body.error.code).toBe("range_too_large");
  });

  it("I3: refuses a missing window with 422 validation_failed", async () => {
    const admin = await signInPlatformAdmin(app, "op152-i3-missing");

    const response = await readOverview("/api/v1/admin/analytics/overview", admin.cookie);
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(422);
    expect(body.error.code).toBe("validation_failed");
  });
});

describe("I4 — the admin label (§9.1)", () => {
  it("I4: refuses an anonymous caller with 401 authentication_required", async () => {
    const response = await readOverview(
      "/api/v1/admin/analytics/overview?from=2026-01-01&to=2026-01-10"
    );
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(401);
    expectContractResponse(response, body);
    expect(body.error.code).toBe("authentication_required");
  });

  it("I4: refuses a signed-in client with 403 forbidden naming the required role", async () => {
    const client = await app.signIn(makeIdentity("op152-i4-client"));

    const response = await readOverview(
      "/api/v1/admin/analytics/overview?from=2026-01-01&to=2026-01-10",
      client.cookie
    );
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(403);
    expectContractResponse(response, body);
    expect(body.error.code).toBe("forbidden");
    expect(body.error.details?.requiredRole).toBe("admin");
  });

  it("I4: refuses an admin whose account never enrolled a second factor with 403 admin_2fa_required", async () => {
    const admin = await signInPlatformAdmin(app, "op152-i4-no-2fa", { twoFactor: false });

    const response = await readOverview(
      "/api/v1/admin/analytics/overview?from=2026-01-01&to=2026-01-10",
      admin.cookie
    );
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(403);
    expectContractResponse(response, body);
    expect(body.error.code).toBe("admin_2fa_required");
    expect(typeof body.error.details?.setupUrl).toBe("string");
  });

  it("I4: answers a 2FA-verified admin", async () => {
    const admin = await signInPlatformAdmin(app, "op152-i4-admin");

    const response = await readOverview(
      "/api/v1/admin/analytics/overview?from=2026-01-01&to=2026-01-10",
      admin.cookie
    );

    expect(response.status).toBe(200);
  });

  it("I4: refuses a non-admin on the series endpoint too", async () => {
    const client = await app.signIn(makeIdentity("op152-i4-client-series"));

    const response = await readSeries(
      "/api/v1/admin/analytics/series?metric=usersSignUps&from=2026-01-01&to=2026-01-10",
      client.cookie
    );
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(403);
    expect(body.error.code).toBe("forbidden");
  });
});

/**
 * The driver read methods, captured before any spy replaces them.
 *
 * A spy that cannot call through would answer an empty result and make the
 * tally prove nothing, so every one of these is the real prototype method,
 * read through its property descriptor exactly as the shipped driver-failure
 * harnesses do.
 */
const driverReads = ((): {
  readonly find: typeof Collection.prototype.find;
  readonly findOne: typeof Collection.prototype.findOne;
  readonly aggregate: typeof Collection.prototype.aggregate;
  readonly countDocuments: typeof Collection.prototype.countDocuments;
} => {
  const read = (method: string): unknown => {
    const descriptor = Object.getOwnPropertyDescriptor(Collection.prototype, method);
    if (descriptor === undefined || typeof descriptor.value !== "function") {
      throw new Error(`the driver's Collection#${method} is missing from the prototype`);
    }
    return descriptor.value;
  };
  return {
    find: read("find") as typeof Collection.prototype.find,
    findOne: read("findOne") as typeof Collection.prototype.findOne,
    aggregate: read("aggregate") as typeof Collection.prototype.aggregate,
    countDocuments: read("countDocuments") as typeof Collection.prototype.countDocuments,
  };
})();

/** A recorded read: which collection a read method was called on. */
interface ReadTally {
  readonly collections: Set<string>;
  restore: () => void;
}

/**
 * Record which collections the next reads touch.
 *
 * Each replacement calls the captured driver method through, so the request
 * answers exactly as it would unspied and the tally is complete rather than
 * merely non-empty.
 *
 * @returns The tally of touched collection names and its restore hook.
 */
function tallyCollectionReads(): ReadTally {
  const collections = new Set<string>();

  const spyFind = vi.spyOn(Collection.prototype, "find").mockImplementation(function (
    this: Collection,
    ...args: Parameters<typeof driverReads.find>
  ) {
    collections.add(this.collectionName);
    return driverReads.find.call(this, ...args);
  } as never);

  const spyFindOne = vi.spyOn(Collection.prototype, "findOne").mockImplementation(function (
    this: Collection,
    ...args: Parameters<typeof driverReads.findOne>
  ) {
    collections.add(this.collectionName);
    return driverReads.findOne.call(this, ...args);
  });

  const spyAggregate = vi.spyOn(Collection.prototype, "aggregate").mockImplementation(function (
    this: Collection,
    ...args: Parameters<typeof driverReads.aggregate>
  ) {
    collections.add(this.collectionName);
    return driverReads.aggregate.call(this, ...args);
  });

  const spyCount = vi.spyOn(Collection.prototype, "countDocuments").mockImplementation(function (
    this: Collection,
    ...args: Parameters<typeof driverReads.countDocuments>
  ) {
    collections.add(this.collectionName);
    return driverReads.countDocuments.call(this, ...args);
  } as never);

  return {
    collections,
    restore: () => {
      spyFind.mockRestore();
      spyFindOne.mockRestore();
      spyAggregate.mockRestore();
      spyCount.mockRestore();
    },
  };
}

describe("I5 — the overview is a rollup read", () => {
  it("I5: reads only analyticsDaily and subscriptions, never a transactional collection", async () => {
    const admin = await signInPlatformAdmin(app, "op152-i5");
    await seedPlatformDays({
      from: "2026-01-01",
      days: 3,
      metricsFor: () => ({ imagesUploaded: 5 }),
    });
    await app.db.collection(COLLECTIONS.subscriptions).insertOne(
      makeSubscriptionRevenueRow({
        tenantId: "64b000000000000000000009",
        status: "active",
        billingCycle: "monthly",
        amountMinor: 49_900,
      })
    );

    const tally = tallyCollectionReads();
    let response: Response;
    try {
      response = await readOverview(
        "/api/v1/admin/analytics/overview?from=2026-01-01&to=2026-01-03",
        admin.cookie
      );
    } finally {
      tally.restore();
    }

    expect(response.status).toBe(200);
    expect([...tally.collections]).toContain(COLLECTIONS.analyticsDaily);
    expect([...tally.collections]).toContain(COLLECTIONS.subscriptions);

    const transactional: readonly string[] = [
      COLLECTIONS.events,
      COLLECTIONS.eventImages,
      COLLECTIONS.selfies,
      COLLECTIONS.faceMatches,
      COLLECTIONS.domainEvents,
      COLLECTIONS.dispatches,
      COLLECTIONS.billingTransactions,
      COLLECTIONS.plans,
      COLLECTIONS.tenants,
      COLLECTIONS.attendeeEventProfiles,
      COLLECTIONS.mediaAssets,
      COLLECTIONS.auditLogs,
    ];
    expect([...tally.collections].filter((name) => transactional.includes(name))).toEqual([]);
  });

  it("I5: reads only analyticsDaily and subscriptions on the series endpoint too", async () => {
    const admin = await signInPlatformAdmin(app, "op152-i5-series");
    await seedPlatformDays({
      from: "2026-01-01",
      days: 3,
      metricsFor: () => ({ imagesUploaded: 5 }),
    });

    const tally = tallyCollectionReads();
    let response: Response;
    try {
      response = await readSeries(
        "/api/v1/admin/analytics/series?metric=imagesUploaded&from=2026-01-01&to=2026-01-03",
        admin.cookie
      );
    } finally {
      tally.restore();
    }

    expect(response.status).toBe(200);
    const transactional: readonly string[] = [
      COLLECTIONS.events,
      COLLECTIONS.eventImages,
      COLLECTIONS.selfies,
      COLLECTIONS.faceMatches,
      COLLECTIONS.domainEvents,
      COLLECTIONS.dispatches,
      COLLECTIONS.billingTransactions,
      COLLECTIONS.plans,
      COLLECTIONS.tenants,
    ];
    expect([...tally.collections].filter((name) => transactional.includes(name))).toEqual([]);
  });
});

describe("I6 — the admin never-return profile", () => {
  it("I6: the overview body carries no §0.15 never-return field", async () => {
    const admin = await signInPlatformAdmin(app, "op152-i6-overview");
    await seedPlatformDays({
      from: "2026-01-01",
      days: 2,
      metricsFor: () => ({ usersSignUps: 1 }),
    });
    await app.db.collection(COLLECTIONS.subscriptions).insertOne(
      makeSubscriptionRevenueRow({
        tenantId: "64b000000000000000000010",
        status: "active",
        billingCycle: "yearly",
        amountMinor: 1_200_000,
      })
    );

    const response = await readOverview(
      "/api/v1/admin/analytics/overview?from=2026-01-01&to=2026-01-02",
      admin.cookie
    );
    const body = (await response.json()) as OverviewBody;

    expect(response.status).toBe(200);
    // The cache header is pinned separately (`private, max-age=60` overrides the
    // pipeline's `no-store`), so this case scans the body for §0.15 directly.
    expect(findForbiddenFields(body, "admin")).toEqual([]);
  });

  it("I6: the series body carries no §0.15 never-return field", async () => {
    const admin = await signInPlatformAdmin(app, "op152-i6-series");
    await seedPlatformDays({
      from: "2026-01-01",
      days: 2,
      metricsFor: () => ({ usersSignUps: 1 }),
    });

    const response = await readSeries(
      "/api/v1/admin/analytics/series?metric=usersSignUps&from=2026-01-01&to=2026-01-02",
      admin.cookie
    );
    const body = (await response.json()) as SeriesBody;

    expect(response.status).toBe(200);
    expectContractResponse(response, body, "admin");
  });
});

describe("the cached read", () => {
  it("serves a private sixty-second cache and a stable ETag for the same window", async () => {
    const admin = await signInPlatformAdmin(app, "op152-cache");
    await seedPlatformDays({
      from: "2026-01-01",
      days: 2,
      metricsFor: () => ({ usersSignUps: 1 }),
    });
    const path = "/api/v1/admin/analytics/overview?from=2026-01-01&to=2026-01-02";

    const first = await readOverview(path, admin.cookie);
    const second = await readOverview(path, admin.cookie);

    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("private, max-age=60");
    expect(typeof first.headers.get("etag")).toBe("string");
    expect(second.headers.get("etag")).toBe(first.headers.get("etag"));
  });

  it("changes the ETag when a later day is rolled up", async () => {
    const admin = await signInPlatformAdmin(app, "op152-cache-etag");
    await seedPlatformDays({
      from: "2026-01-01",
      days: 2,
      metricsFor: () => ({ usersSignUps: 1 }),
    });
    const path = "/api/v1/admin/analytics/overview?from=2026-01-01&to=2026-01-03";

    const before = await readOverview(path, admin.cookie);
    await seedPlatformDays({
      from: "2026-01-03",
      days: 1,
      metricsFor: () => ({ usersSignUps: 4 }),
    });
    const after = await readOverview(path, admin.cookie);

    expect(before.headers.get("etag")).not.toBe(after.headers.get("etag"));
  });
});
