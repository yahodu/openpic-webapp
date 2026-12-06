import { ObjectId } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { POST as createSubscription } from "@/app/api/v1/admin/subscriptions/route";
import { COLLECTIONS } from "@/server/db/collections";
import { checkEntitlement } from "@/server/services/entitlements";

import { makeEntitlement, makePlan, makePrice } from "../factories/plan";
import { startTestApp, type TestApp } from "../helpers/authed-app";
import { adminRequest, signInPlatformAdmin, type AdminCaller } from "../helpers/admin-session";
import { expectContractResponse } from "../helpers/contract-response";
import { MONGO_READY_HOOK_TIMEOUT_MS } from "../helpers/db";
import { makeSubscriptionRow } from "../factories/subscription-row";

/**
 * I2 — a manual/Enterprise subscription created by an operator grants the plan's
 * entitlements (OP-149 §2, contract §9.7; schema §14.3, §23).
 *
 * §9.7: *"`POST /admin/subscriptions`: Manual/Enterprise subscription.
 * `paymentMethodKind: "invoice"|"manual"`, no `externalRefs`. Already supported
 * by the schema with no changes."* The sentence that matters is the user
 * story's: an Enterprise deal signed on paper must give the customer what they
 * paid for **without a provider mandate**, and it must do it through the same
 * entitlement read model every route already uses — `checkEntitlement` resolves
 * `activePlanKey` → the plan document → the effective limit (schema §14.2).
 *
 * So this is not a "does the route insert a row" test. It asserts the
 * consequence: after the operator's create, the tenant's own metered check
 * answers `allowed` at the plan's limit and `plan_limit` one past it. A row
 * written with the wrong `status`, a `subscribedPlanKey` that disagrees with
 * `activePlanKey`, or no `subscribedPlanVersion` snapshot would leave the
 * entitlements service reading `free` and the customer with nothing.
 *
 * ## Contract expected of the implementation
 *
 * ```ts
 * @/app/api/v1/admin/subscriptions/route
 *   POST({
 *     reason,
 *     tenantId,            // 24-hex workspace id
 *     planKey,
 *     paymentMethodKind,   // "invoice" | "manual"
 *     currentPeriodStart,  // ISO 8601
 *     currentPeriodEnd,    // ISO 8601
 *   }) -> 201 Row
 * ```
 *
 * - the created row is `status: "active"`, `activePlanKey` = `subscribedPlanKey`
 *   = the body's `planKey`, `subscribedPlanVersion` = the stored plan's
 *   `version`, `currency` from the plan's active price, `externalRefs: []`
 *   (there is no mandate to reference) and a `statusHistory` entry
 *   `{from: null, to: "active", actor: "admin", reason}`;
 * - one `audit_logs` row with `target: {kind: "subscription", id}` (§9.1);
 * - a second live subscription for the same tenant is `409
 *   subscription_already_active` carrying `details.subscriptionId` — schema
 *   §14.3's partial unique index is the authority, and the refusal names the
 *   row that holds the slot;
 * - `externalRefs` in the body is `422 forbidden_field` naming it: §9.7 says a
 *   manual/Enterprise row has none, and a vendor ref invented by an operator
 *   would make every later webhook match the wrong row;
 * - a `paymentMethodKind` outside `invoice|manual` is `422 validation_failed`;
 * - an unknown `planKey` is `422 validation_failed` and an unknown `tenantId` is
 *   `404 not_found` — neither writes a row.
 *
 * ## Assumption recorded in the ADR
 *
 * The plan is looked up by `key` and **must be `active`**; a retired
 * (`active: false`) tier is refused exactly like an unknown one, because §9.3's
 * grandfathering promise is about existing subscriptions, not new deals.
 */

/** The Enterprise tier this suite sells by hand. */
const ENTERPRISE_PLAN_KEY = "enterprise";

/** The metered key the entitlement consequence is read through. */
const ENTITLEMENT_KEY = "events.active";

let app: TestApp;
let admin: AdminCaller;

beforeAll(async () => {
  app = await startTestApp({ prefix: "op149-manual" });
  admin = await signInPlatformAdmin(app, "op149-manual-admin");
}, MONGO_READY_HOOK_TIMEOUT_MS);

afterAll(async () => {
  await app.cleanup();
});

beforeEach(async () => {
  await Promise.all(
    [
      COLLECTIONS.tenants,
      COLLECTIONS.subscriptions,
      COLLECTIONS.plans,
      COLLECTIONS.billingTransactions,
      COLLECTIONS.auditLogs,
      COLLECTIONS.usageCounters,
      COLLECTIONS.entitlementGrants,
      COLLECTIONS.domainEvents,
    ].map((name) => app.db.collection(name).deleteMany({}))
  );
});

/** The §0.6 failure envelope, as these cases read it. */
interface ErrorBody {
  readonly error: {
    readonly code: string;
    readonly details?: {
      readonly fields?: unknown;
      readonly subscriptionId?: string;
    };
  };
}

/** Read a response body as a shape the case asserts on. */
async function readJson<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

/** Read the §0.6 error envelope. */
async function errorOf(response: Response): Promise<ErrorBody["error"]> {
  return (await readJson<ErrorBody>(response)).error;
}

/** Seed a tenant row (schema §13.3) and answer its string hex id. */
async function seedTenant(slug: string): Promise<string> {
  const _id = new ObjectId();
  await app.db.collection(COLLECTIONS.tenants).insertOne({
    _id,
    slug,
    name: `OP149 ${slug}`,
    status: "active",
    ownerUserId: new ObjectId(),
    billingContactUserId: new ObjectId(),
    dataRegion: "in",
    counters: {
      eventCount: 0,
      activeEventCount: 0,
      imageCount: 0,
      storageBytes: 0,
      attendeeCount: 0,
      reconciledAt: null,
    },
    settings: {
      defaultTimeZone: "Asia/Kolkata",
      brandLogoAssetId: null,
      defaultWatermarkAssetId: null,
    },
    createdAt: new Date("2026-12-01T00:00:00.000Z"),
    schemaVersion: 1,
  });
  return _id.toHexString();
}

/** Seed the Enterprise tier at `limit` active events. */
async function seedEnterprisePlan(limit: number, active = true): Promise<number> {
  const plan = makePlan({
    key: ENTERPRISE_PLAN_KEY,
    name: "Enterprise",
    tierRank: 4,
    selfServe: false,
    salesAssisted: true,
    active,
    version: 3,
    prices: [
      makePrice({
        priceKey: "enterprise-annual-inr",
        billingCycle: "yearly",
        amountMinor: 4_999_900,
        currency: "INR",
      }),
    ],
    entitlements: {
      [ENTITLEMENT_KEY]: makeEntitlement({ limit, resetPeriod: "monthly", enforcement: "hard" }),
    },
  });
  await app.db.collection(COLLECTIONS.plans).insertOne({ ...plan });
  return plan.version;
}

/** A manual Enterprise create body, with the legal fields already filled. */
function manualBody(tenantId: string): Record<string, unknown> {
  return {
    reason: "Enterprise agreement EA-2026-114 signed offline",
    tenantId,
    planKey: ENTERPRISE_PLAN_KEY,
    paymentMethodKind: "invoice",
    currentPeriodStart: "2026-12-01T00:00:00.000Z",
    currentPeriodEnd: "2027-12-01T00:00:00.000Z",
  };
}

/** Stored subscription rows for one tenant. */
async function subscriptionsOf(tenantId: string): Promise<Array<Record<string, unknown>>> {
  const rows = await app.db
    .collection(COLLECTIONS.subscriptions)
    .find({ tenantId })
    .sort({ _id: 1 })
    .toArray();
  return rows;
}

describe("I2 — a manual Enterprise subscription grants its plan's entitlements", () => {
  it("I2: the create answers 201 and checkEntitlement reads the Enterprise limit", async () => {
    // Arrange — a tenant with no subscription at all (the `none` state, §14.3).
    const tenantId = await seedTenant("op149-manual-grant");
    const version = await seedEnterprisePlan(50);

    // Act
    const response = await createSubscription(
      adminRequest("/api/v1/admin/subscriptions", {
        method: "POST",
        cookie: admin.cookie,
        body: manualBody(tenantId),
      })
    );
    const served = await readJson<Record<string, unknown>>(response.clone());

    // Assert — the wire, then the consequence the story is about.
    expect(response.status).toBe(201);
    expectContractResponse(response, await response.clone().json());
    expect(served).toMatchObject({
      tenantId,
      subscribedPlanKey: ENTERPRISE_PLAN_KEY,
      activePlanKey: ENTERPRISE_PLAN_KEY,
      subscribedPlanVersion: version,
      status: "active",
      paymentMethodKind: "invoice",
      currency: "INR",
    });
    // §0.15: the row is stored with `externalRefs: []` (below) but the served
    // row is projected — neither `_id` nor the routing `externalRefs` reaches
    // the wire.
    expect(served).not.toHaveProperty("_id");
    expect(served).not.toHaveProperty("externalRefs");

    const stored = await subscriptionsOf(tenantId);
    expect(stored).toHaveLength(1);
    expect(stored[0]?.externalRefs).toEqual([]);
    expect(stored[0]?.statusHistory).toEqual([
      expect.objectContaining({ from: null, to: "active", actor: "admin" }),
    ]);

    await expect(
      checkEntitlement(tenantId, ENTITLEMENT_KEY, 50, {}, { db: app.db })
    ).resolves.toMatchObject({
      allowed: true,
      limit: 50,
      effectiveLimit: 50,
      used: 0,
    });
    await expect(
      checkEntitlement(tenantId, ENTITLEMENT_KEY, 51, {}, { db: app.db })
    ).resolves.toMatchObject({ allowed: false, reason: "plan_limit" });
  });

  it("I2: the create writes one audit row naming the created subscription", async () => {
    // Arrange
    const tenantId = await seedTenant("op149-manual-audit");
    await seedEnterprisePlan(10);

    // Act
    const response = await createSubscription(
      adminRequest("/api/v1/admin/subscriptions", {
        method: "POST",
        cookie: admin.cookie,
        body: manualBody(tenantId),
      })
    );
    const served = await readJson<Record<string, unknown>>(response.clone());

    // Assert
    expect(response.status).toBe(201);
    const audits = await app.db.collection(COLLECTIONS.auditLogs).find({}).toArray();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: expect.stringMatching(/^admin\./),
      target: { kind: "subscription", id: served.id },
    });
  });

  it("I2: a second live subscription for the same tenant answers 409 subscription_already_active", async () => {
    // Arrange — the tenant already has a live row; schema §14.3 allows one.
    const tenantId = await seedTenant("op149-manual-duplicate");
    await seedEnterprisePlan(10);
    const existing = makeSubscriptionRow({ tenantId });
    await app.db.collection(COLLECTIONS.subscriptions).insertOne({ ...existing });

    // Act
    const response = await createSubscription(
      adminRequest("/api/v1/admin/subscriptions", {
        method: "POST",
        cookie: admin.cookie,
        body: manualBody(tenantId),
      })
    );
    const failure = await errorOf(response.clone());

    // Assert — the refusal names the row holding the slot, and writes nothing.
    expect(response.status).toBe(409);
    expectContractResponse(response, await response.clone().json());
    expect(failure.code).toBe("subscription_already_active");
    expect(failure.details?.subscriptionId).toBe(existing._id.toHexString());
    expect(await subscriptionsOf(tenantId)).toHaveLength(1);
  });
});

describe("I2 — the create refuses what a manual deal must not carry", () => {
  it("I2: an externalRefs in the body answers 422 forbidden_field naming it", async () => {
    // Arrange
    const tenantId = await seedTenant("op149-manual-refs");
    await seedEnterprisePlan(10);

    // Act
    const response = await createSubscription(
      adminRequest("/api/v1/admin/subscriptions", {
        method: "POST",
        cookie: admin.cookie,
        body: {
          ...manualBody(tenantId),
          externalRefs: [{ provider: "cashfree", env: "sandbox", kind: "subscription", id: "x" }],
        },
      })
    );
    const failure = await errorOf(response.clone());

    // Assert
    expect(response.status).toBe(422);
    expect(failure.code).toBe("forbidden_field");
    expect(failure.details?.fields).toEqual(["externalRefs"]);
    expect(await subscriptionsOf(tenantId)).toHaveLength(0);
  });

  it("I2: a paymentMethodKind outside invoice|manual answers 422 validation_failed", async () => {
    // Arrange
    const tenantId = await seedTenant("op149-manual-kind");
    await seedEnterprisePlan(10);

    // Act
    const response = await createSubscription(
      adminRequest("/api/v1/admin/subscriptions", {
        method: "POST",
        cookie: admin.cookie,
        body: { ...manualBody(tenantId), paymentMethodKind: "card" },
      })
    );
    const failure = await errorOf(response.clone());

    // Assert
    expect(response.status).toBe(422);
    expect(failure.code).toBe("validation_failed");
    expect(await subscriptionsOf(tenantId)).toHaveLength(0);
  });

  it("I2: an unknown planKey answers 422 validation_failed and writes no row", async () => {
    // Arrange — only the Enterprise tier exists.
    const tenantId = await seedTenant("op149-manual-unknown-plan");
    await seedEnterprisePlan(10);

    // Act
    const response = await createSubscription(
      adminRequest("/api/v1/admin/subscriptions", {
        method: "POST",
        cookie: admin.cookie,
        body: { ...manualBody(tenantId), planKey: "platinum" },
      })
    );

    // Assert
    expect(response.status).toBe(422);
    expect((await errorOf(response.clone())).code).toBe("validation_failed");
    expect(await subscriptionsOf(tenantId)).toHaveLength(0);
  });

  it("I2: an unknown tenantId answers 404 not_found and writes no row", async () => {
    // Arrange
    await seedEnterprisePlan(10);
    const unknownTenant = new ObjectId().toHexString();

    // Act
    const response = await createSubscription(
      adminRequest("/api/v1/admin/subscriptions", {
        method: "POST",
        cookie: admin.cookie,
        body: manualBody(unknownTenant),
      })
    );

    // Assert
    expect(response.status).toBe(404);
    expect((await errorOf(response.clone())).code).toBe("not_found");
    expect(await app.db.collection(COLLECTIONS.subscriptions).countDocuments({})).toBe(0);
  });
});
