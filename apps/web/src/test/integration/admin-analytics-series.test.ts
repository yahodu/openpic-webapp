import { ObjectId } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { GET as getSeries } from "@/app/api/v1/admin/analytics/series/route";
import { GET as getTopTenants } from "@/app/api/v1/admin/analytics/top-tenants/route";
import { COLLECTIONS } from "@/server/db/collections";

import { startTestApp, type TestApp } from "../helpers/authed-app";
import { adminRequest, signInPlatformAdmin } from "../helpers/admin-session";
import { expectContractResponse } from "../helpers/contract-response";
import { makePlatformDailyRow } from "../factories/platform-analytics";

/**
 * I2 — `GET /api/v1/admin/analytics/series` and `top-tenants` (OP-152, contract
 * §9.11, schema §20.1).
 *
 * The series endpoint is the chart behind the dashboard, and it serves the
 * **same stored days** at three granularities. The one case that cannot be
 * fudged is a week that straddles a month boundary: the rollup wrote IST
 * calendar days, so the fortnight 2026-01-26 … 2026-02-08 must answer two
 * Monday-anchored buckets of seven, never three buckets split at the month edge
 * and never two buckets of six and eight.
 *
 * ## Response shape this spec pins
 *
 * ```json
 * {
 *   "metric": "imagesUploaded",
 *   "from": "2026-01-26",
 *   "to": "2026-02-08",
 *   "granularity": "week",
 *   "series": [{ "dateKey": "2026-01-26", "value": 7 }, { "dateKey": "2026-02-02", "value": 7 }],
 *   "computedAt": "2026-12-06T00:00:00.000Z",
 *   "note": "Rolled up nightly. Today's figures are partial."
 * }
 * ```
 *
 * ```
 * GET /api/v1/admin/analytics/top-tenants?metric&from&to&limit<=50
 * { "metric": "imagesUploaded", "from": "…", "to": "…",
 *   "data": [{ "tenantId": "6702f200…", "value": 1200 }],
 *   "computedAt": "…", "note": "…" }
 * ```
 *
 * ## Assumptions (ADR-1023)
 *
 * - A1 — a day with no stored row is **absent** from a day-granularity series,
 *   matching the shipped tenant analytics read (ADR-0640 §A9): a synthetic zero
 *   day is indistinguishable from a real zero-activity day.
 * - A2 — `top-tenants` ranks by the metric's **sum** over the window, descending,
 *   and serves the tenant id only (never a name, slug or contact) — §0.15.
 * - A3 — `limit` defaults to 10 and is refused above 50 with `422
 *   validation_failed` naming `limit`.
 */

/** The note the platform reads carry while today's rollup is still pending. */
const PARTIAL_TODAY_NOTE = "Rolled up nightly. Today's figures are partial.";

/** The §0.6 failure envelope, as these cases read it. */
interface ErrorBody {
  readonly error: {
    readonly code: string;
    readonly details?: { readonly fields?: ReadonlyArray<{ readonly path?: string }> };
  };
}

/** The series body, as far as this spec reads it. */
interface SeriesBody {
  readonly metric: string;
  readonly from: string;
  readonly to: string;
  readonly granularity: string;
  readonly series: ReadonlyArray<{ readonly dateKey: string; readonly value: number }>;
  readonly computedAt: string;
  readonly note: string;
}

/** The top-tenants body, as far as this spec reads it. */
interface TopTenantsBody {
  readonly metric: string;
  readonly data: ReadonlyArray<{ readonly tenantId: string; readonly value: number }>;
}

let app: TestApp;

beforeAll(async () => {
  app = await startTestApp({ prefix: "op152-series" });
}, 120_000);

afterAll(async () => {
  await app.cleanup();
});

beforeEach(async () => {
  await app.db.collection(COLLECTIONS.analyticsDaily).deleteMany({});
});

/** The `YYYY-MM-DD` day key `offset` days after `start`. */
function dayKeyAfter(start: string, offset: number): string {
  const base = Date.parse(`${start}T00:00:00.000Z`);
  return new Date(base + offset * 86_400_000).toISOString().slice(0, 10);
}

/** Insert one platform-scope row per day for `metricName`. */
async function seedMetricDays(input: {
  readonly from: string;
  readonly days: number;
  readonly metric: string;
  readonly valueFor: (dayIndex: number) => number;
}): Promise<void> {
  const rows = Array.from({ length: input.days }, (_unused, index) =>
    makePlatformDailyRow({
      dateKey: dayKeyAfter(input.from, index),
      metrics: { [input.metric]: input.valueFor(index + 1) },
    })
  );
  await app.db.collection(COLLECTIONS.analyticsDaily).insertMany(rows.map((row) => ({ ...row })));
}

/** Read a series as a 2FA-verified admin. */
function readSeries(path: string, cookie: string): Promise<Response> {
  return getSeries(adminRequest(path, { method: "GET", cookie }));
}

/** Read the top-tenants ranking as a 2FA-verified admin. */
function readTopTenants(path: string, cookie: string): Promise<Response> {
  return getTopTenants(adminRequest(path, { method: "GET", cookie }));
}

describe("I2 — week granularity across a month boundary", () => {
  it("I2: sums a fortnight into two Monday-anchored weeks that straddle January and February", async () => {
    const admin = await signInPlatformAdmin(app, "op152-i2-week");
    await seedMetricDays({
      from: "2026-01-26",
      days: 14,
      metric: "imagesUploaded",
      valueFor: () => 1,
    });

    const response = await readSeries(
      "/api/v1/admin/analytics/series?metric=imagesUploaded&from=2026-01-26&to=2026-02-08&granularity=week",
      admin.cookie
    );
    const body = (await response.json()) as SeriesBody;

    expect(response.status).toBe(200);
    expect(body.series).toEqual([
      { dateKey: "2026-01-26", value: 7 },
      { dateKey: "2026-02-02", value: 7 },
    ]);
  });

  it("I2: echoes the metric, the window and the granularity it served", async () => {
    const admin = await signInPlatformAdmin(app, "op152-i2-echo");
    await seedMetricDays({
      from: "2026-01-26",
      days: 14,
      metric: "imagesUploaded",
      valueFor: () => 2,
    });

    const response = await readSeries(
      "/api/v1/admin/analytics/series?metric=imagesUploaded&from=2026-01-26&to=2026-02-08&granularity=week",
      admin.cookie
    );
    const body = (await response.json()) as SeriesBody;

    expect(body.metric).toBe("imagesUploaded");
    expect(body.from).toBe("2026-01-26");
    expect(body.to).toBe("2026-02-08");
    expect(body.granularity).toBe("week");
    expect(body.note).toBe(PARTIAL_TODAY_NOTE);
    expect(Number.isNaN(Date.parse(body.computedAt))).toBe(false);
  });

  it("I2: sums a fortnight into two calendar months", async () => {
    const admin = await signInPlatformAdmin(app, "op152-i2-month");
    await seedMetricDays({
      from: "2026-01-26",
      days: 14,
      metric: "imagesUploaded",
      valueFor: () => 3,
    });

    const response = await readSeries(
      "/api/v1/admin/analytics/series?metric=imagesUploaded&from=2026-01-26&to=2026-02-08&granularity=month",
      admin.cookie
    );
    const body = (await response.json()) as SeriesBody;

    expect(body.series).toEqual([
      { dateKey: "2026-01", value: 18 },
      { dateKey: "2026-02", value: 24 },
    ]);
  });

  it("I2: defaults to day granularity and serves only the stored days", async () => {
    const admin = await signInPlatformAdmin(app, "op152-i2-day");
    await seedMetricDays({
      from: "2026-01-26",
      days: 3,
      metric: "imagesUploaded",
      valueFor: (day) => day,
    });
    // Remove the middle day: a gap is absent, never a synthetic zero.
    await app.db
      .collection(COLLECTIONS.analyticsDaily)
      .deleteOne({ "scope.kind": "platform", dateKey: "2026-01-27" });

    const response = await readSeries(
      "/api/v1/admin/analytics/series?metric=imagesUploaded&from=2026-01-26&to=2026-01-28",
      admin.cookie
    );
    const body = (await response.json()) as SeriesBody;

    expect(body.granularity).toBe("day");
    expect(body.series).toEqual([
      { dateKey: "2026-01-26", value: 1 },
      { dateKey: "2026-01-28", value: 3 },
    ]);
  });

  it("I2: answers an empty series when nothing was rolled up in the window", async () => {
    const admin = await signInPlatformAdmin(app, "op152-i2-empty");

    const response = await readSeries(
      "/api/v1/admin/analytics/series?metric=usersSignUps&from=2026-03-01&to=2026-03-05",
      admin.cookie
    );
    const body = (await response.json()) as SeriesBody;

    expect(response.status).toBe(200);
    expect(body.series).toEqual([]);
  });
});

describe("I2 — the series parameters are validated", () => {
  it("refuses an unknown metric with 422 validation_failed naming metric", async () => {
    const admin = await signInPlatformAdmin(app, "op152-i2-unknown");
    const response = await readSeries(
      "/api/v1/admin/analytics/series?metric=gmv&from=2026-01-01&to=2026-01-05",
      admin.cookie
    );
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(422);
    expectContractResponse(response, body);
    expect(body.error.code).toBe("validation_failed");
    expect(body.error.details?.fields?.map((field) => field.path)).toEqual(["metric"]);
  });

  it("refuses a missing metric with 422 validation_failed", async () => {
    const admin = await signInPlatformAdmin(app, "op152-i2-missing-metric");
    const response = await readSeries(
      "/api/v1/admin/analytics/series?from=2026-01-01&to=2026-01-05",
      admin.cookie
    );
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(422);
    expect(body.error.code).toBe("validation_failed");
  });

  it("refuses an unknown granularity with 422 validation_failed", async () => {
    const admin = await signInPlatformAdmin(app, "op152-i2-unknown-granularity");
    const response = await readSeries(
      "/api/v1/admin/analytics/series?metric=usersSignUps&from=2026-01-01&to=2026-01-05&granularity=year",
      admin.cookie
    );
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(422);
    expect(body.error.code).toBe("validation_failed");
  });
});

describe("top-tenants — the tenant ranking", () => {
  it("ranks tenants by the metric's sum over the window, descending", async () => {
    const admin = await signInPlatformAdmin(app, "op152-top-rank");
    const small = new ObjectId("64c000000000000000000001");
    const large = new ObjectId("64c000000000000000000002");
    const middle = new ObjectId("64c000000000000000000003");
    const rows = [
      makePlatformDailyRow({
        dateKey: "2026-01-01",
        scope: { kind: "tenant", id: small },
        metrics: { imagesUploaded: 5 },
      }),
      makePlatformDailyRow({
        dateKey: "2026-01-01",
        scope: { kind: "tenant", id: large },
        metrics: { imagesUploaded: 900 },
      }),
      makePlatformDailyRow({
        dateKey: "2026-01-02",
        scope: { kind: "tenant", id: large },
        metrics: { imagesUploaded: 300 },
      }),
      makePlatformDailyRow({
        dateKey: "2026-01-01",
        scope: { kind: "tenant", id: middle },
        metrics: { imagesUploaded: 40 },
      }),
    ];
    await app.db.collection(COLLECTIONS.analyticsDaily).insertMany(rows.map((row) => ({ ...row })));

    const response = await readTopTenants(
      "/api/v1/admin/analytics/top-tenants?metric=imagesUploaded&from=2026-01-01&to=2026-01-02",
      admin.cookie
    );
    const body = (await response.json()) as TopTenantsBody;

    expect(response.status).toBe(200);
    expect(body.metric).toBe("imagesUploaded");
    expect(body.data).toEqual([
      { tenantId: large.toHexString(), value: 1200 },
      { tenantId: middle.toHexString(), value: 40 },
      { tenantId: small.toHexString(), value: 5 },
    ]);
  });

  it("honours an explicit limit", async () => {
    const admin = await signInPlatformAdmin(app, "op152-top-limit");
    const rows = [1, 2, 3, 4].map((index) =>
      makePlatformDailyRow({
        dateKey: "2026-01-01",
        scope: { kind: "tenant", id: new ObjectId(`64c00000000000000000001${String(index)}`) },
        metrics: { imagesUploaded: index * 10 },
      })
    );
    await app.db.collection(COLLECTIONS.analyticsDaily).insertMany(rows.map((row) => ({ ...row })));

    const response = await readTopTenants(
      "/api/v1/admin/analytics/top-tenants?metric=imagesUploaded&from=2026-01-01&to=2026-01-01&limit=2",
      admin.cookie
    );
    const body = (await response.json()) as TopTenantsBody;

    expect(body.data).toHaveLength(2);
    expect(body.data.map((row) => row.value)).toEqual([40, 30]);
  });

  it("refuses a limit above fifty with 422 validation_failed naming limit", async () => {
    const admin = await signInPlatformAdmin(app, "op152-top-limit-refused");
    const response = await readTopTenants(
      "/api/v1/admin/analytics/top-tenants?metric=imagesUploaded&from=2026-01-01&to=2026-01-01&limit=51",
      admin.cookie
    );
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(422);
    expect(body.error.code).toBe("validation_failed");
    expect(body.error.details?.fields?.map((field) => field.path)).toEqual(["limit"]);
  });

  it("serves only the tenant id and the value, never a name or contact", async () => {
    const admin = await signInPlatformAdmin(app, "op152-top-profile");
    await app.db.collection(COLLECTIONS.analyticsDaily).insertOne({
      ...makePlatformDailyRow({
        dateKey: "2026-01-01",
        scope: { kind: "tenant", id: new ObjectId("64c00000000000000000000a") },
        metrics: { imagesUploaded: 7 },
      }),
    });

    const response = await readTopTenants(
      "/api/v1/admin/analytics/top-tenants?metric=imagesUploaded&from=2026-01-01&to=2026-01-01",
      admin.cookie
    );
    const body = (await response.json()) as TopTenantsBody;

    expect(response.status).toBe(200);
    expect(Object.keys(body.data[0] ?? {}).sort()).toEqual(["tenantId", "value"]);
    expectContractResponse(response, body, "admin");
  });
});
