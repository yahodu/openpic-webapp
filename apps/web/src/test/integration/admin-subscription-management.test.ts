import { ObjectId } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { POST as creditSubscription } from "@/app/api/v1/admin/subscriptions/[subscriptionId]/credit/route";
import { PATCH as patchSubscription } from "@/app/api/v1/admin/subscriptions/[subscriptionId]/route";
import { GET as listSubscriptions } from "@/app/api/v1/admin/subscriptions/route";
import { COLLECTIONS } from "@/server/db/collections";

import { makeIdentity, startTestApp, type TestApp } from "../helpers/authed-app";
import { adminRequest, signInPlatformAdmin, type AdminCaller } from "../helpers/admin-session";
import { expectContractResponse } from "../helpers/contract-response";
import { MONGO_READY_HOOK_TIMEOUT_MS } from "../helpers/db";
import { makeSubscriptionRow } from "../factories/subscription-row";

/**
 * I1 / I4 / I6 + the dunning-cohort read — the admin subscription surface of
 * contract §9.7 (schema §14.3/§14.4; invariant C6).
 *
 * The user story is *"as a billing operator, I want manual subscriptions,
 * restricted edits and webhook replay so that Enterprise deals and incidents are
 * handled without touching user content."* Three sentences carry it:
 *
 *   - **§9.7's restricted PATCH.** The six writable fields are the whole of what
 *     an operator may change, and *"any attempt to touch an event/media field →
 *     `422 forbidden_field`"*. I1 is that refusal at the wire.
 *   - **§9.1's reason gate.** The PATCH is financially material, so a body
 *     without `reason` is `422 reason_required` and writes **nothing** — no
 *     status move, no audit row.
 *   - **I6's collection diff.** With a tenant that owns events, images and
 *     assets seeded, a PATCH must change `subscriptions` (and the `audit_logs`
 *     row §9.1 requires) and nothing else. That is C6 made structural: the diff
 *     names every collection that changed, so a write into `event_images` fails
 *     the assertion by name.
 *
 * ## Contract expected of the implementation
 *
 * ```ts
 * @/app/api/v1/admin/subscriptions/route
 *   GET  -> 200 { data: Row[], page: { nextCursor, hasMore, limit } }
 * @/app/api/v1/admin/subscriptions/[subscriptionId]/route
 *   PATCH({ reason, status?, activePlanKey?, currentPeriodEnd?, gracePeriodEndsAt?,
 *           pendingDueMinor?, scheduledChange? }) -> 200 Row
 * @/app/api/v1/admin/subscriptions/[subscriptionId]/credit/route
 *   POST({ reason, amountMinor, kind? }) -> 201 LedgerRow
 * ```
 *
 * - Every route is an `admin` route (§9.1): no cookie is `401
 *   authentication_required`, a signed-in non-admin is `403 forbidden` with
 *   `details.requiredRole: "admin"`.
 * - A served subscription row carries its `id` (hex) and **never** `_id`; the
 *   list answers the same `page` envelope the shipped admin list serves
 *   (`GET /admin/tenants`), with at most `limit` rows.
 * - `PATCH` appends a §14.3 `statusHistory` entry `{from, to, at, reason,
 *   actor: "admin"}` when the status moves, and honours every other writable
 *   field without inventing one.
 * - `POST …/credit` writes one **append-only** `billing_transactions` row —
 *   `kind: "credit"` by default (`"adjustment"` when the body says so),
 *   `amountMinor` an integer in minor units, `currency` copied from the
 *   subscription — and never touches the subscription row.
 * - `?status=`, `?planKey=` and `?graceEndingBefore=` are the §9.7 dunning-cohort
 *   filters; `graceEndingBefore` compares the stored `gracePeriodEndsAt`.
 *
 * ## Assumptions recorded in ADR-1017
 *
 * - The list envelope is the shipped admin `{ data, page }` shape rather than a
 *   bare `{ data }`, because §0.8 requires cursor pagination and every other
 *   `/admin/**` list already answers `page`.
 * - The `Location` header a `201` create carries (`POST /admin/subscriptions`,
 *   pinned in `admin-manual-subscription.test.ts`) is not asserted on the credit
 *   route: §9.7 does not make the credit a addressable resource.
 * - The ledger row's `status` is `succeeded`: a manual credit is money that has
 *   already moved, not an intent.
 */

/** The instant the dunning filter is evaluated against. */
const FILTER_AT = "2026-12-10T00:00:00.000Z";

let app: TestApp;
let admin: AdminCaller;

beforeAll(async () => {
  app = await startTestApp({ prefix: "op149-subs" });
  admin = await signInPlatformAdmin(app, "op149-subs-admin");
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
      COLLECTIONS.events,
      COLLECTIONS.eventImages,
      COLLECTIONS.mediaAssets,
      COLLECTIONS.faceMatches,
      COLLECTIONS.domainEvents,
    ].map((name) => app.db.collection(name).deleteMany({}))
  );
});

/** The §0.6 failure envelope, as these cases read it. */
interface ErrorBody {
  readonly error: {
    readonly code: string;
    readonly details?: { readonly fields?: unknown; readonly requiredRole?: string };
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

/** Seed one stored subscription and answer its id. */
async function seedSubscription(
  overrides: Parameters<typeof makeSubscriptionRow>[0] = {}
): Promise<string> {
  const row = makeSubscriptionRow(overrides);
  await app.db.collection(COLLECTIONS.subscriptions).insertOne({ ...row });
  return row._id.toHexString();
}

/** Seed the tenant content a C6 diff must prove untouched (schema §15). */
async function seedTenantContent(tenantId: string): Promise<void> {
  const eventId = new ObjectId();
  await Promise.all([
    app.db.collection(COLLECTIONS.events).insertOne({
      _id: eventId,
      tenantId,
      slug: "op149-gala",
      name: "OP149 Gala",
      status: "live",
      createdAt: new Date("2026-12-01T00:00:00.000Z"),
    }),
    app.db.collection(COLLECTIONS.eventImages).insertOne({
      _id: new ObjectId(),
      tenantId,
      eventId,
      mediaAssetId: new ObjectId(),
      status: "indexed",
      createdAt: new Date("2026-12-01T00:00:00.000Z"),
    }),
    app.db.collection(COLLECTIONS.mediaAssets).insertOne({
      _id: new ObjectId(),
      tenantId,
      eventId,
      kind: "image",
      refCount: 1,
      createdAt: new Date("2026-12-01T00:00:00.000Z"),
    }),
    app.db.collection(COLLECTIONS.faceMatches).insertOne({
      _id: new ObjectId(),
      tenantId,
      eventId,
      score: 0.94,
      createdAt: new Date("2026-12-01T00:00:00.000Z"),
    }),
  ]);
}

/** Read a stored subscription row back, failing loudly when it vanished. */
async function storedSubscription(id: string): Promise<Record<string, unknown>> {
  const row = await app.db.collection(COLLECTIONS.subscriptions).findOne({ _id: new ObjectId(id) });
  if (row === null) {
    throw new Error(`subscription ${id} not found`);
  }
  return row;
}

/** A whole-database snapshot: every collection name mapped to its sorted rows. */
async function snapshotDatabase(): Promise<Map<string, string>> {
  const names = (await app.db.listCollections().toArray())
    .map((collection) => collection.name)
    .sort();
  const snapshot = new Map<string, string>();
  for (const name of names) {
    const docs = await app.db.collection(name).find({}).sort({ _id: 1 }).toArray();
    snapshot.set(name, JSON.stringify(docs));
  }
  return snapshot;
}

/** The collection names whose contents differ between two snapshots. */
function changedCollections(before: Map<string, string>, after: Map<string, string>): string[] {
  const names = [...new Set([...before.keys(), ...after.keys()])].sort();
  return names.filter((name) => before.get(name) !== after.get(name));
}

describe("I1 — the PATCH refuses content fields (invariant C6, §9.7)", () => {
  it("I1: a PATCH carrying eventId answers 422 forbidden_field naming it and writes nothing", async () => {
    // Arrange
    const tenantId = await seedTenant("op149-c6-refusal");
    const subscriptionId = await seedSubscription({ tenantId });
    // The whole stored row, serialised: a byte-identical pre-image proves the
    // refusal wrote nothing at all, not merely that one field survived.
    const before = JSON.stringify(await storedSubscription(subscriptionId));

    // Act
    const response = await patchSubscription(
      adminRequest(`/api/v1/admin/subscriptions/${subscriptionId}`, {
        method: "PATCH",
        cookie: admin.cookie,
        body: { eventId: new ObjectId().toHexString(), reason: "move to the gala" },
      })
    );
    const failure = await errorOf(response.clone());

    // Assert
    expect(response.status).toBe(422);
    expectContractResponse(response, await response.clone().json());
    expect(failure.code).toBe("forbidden_field");
    expect(failure.details?.fields).toEqual(["eventId"]);
    expect(JSON.stringify(await storedSubscription(subscriptionId))).toBe(before);
  });

  it("I1: a PATCH carrying a biometric field beside a legal edit is refused as forbidden_field", async () => {
    // Arrange
    const tenantId = await seedTenant("op149-c6-biometric");
    const subscriptionId = await seedSubscription({ tenantId });

    // Act
    const response = await patchSubscription(
      adminRequest(`/api/v1/admin/subscriptions/${subscriptionId}`, {
        method: "PATCH",
        cookie: admin.cookie,
        body: { status: "past_due", faceVector: [0.1, 0.2, 0.3], reason: "incident" },
      })
    );
    const failure = await errorOf(response.clone());

    // Assert — the legal edit in the same body is not applied either.
    expect(response.status).toBe(422);
    expect(failure.code).toBe("forbidden_field");
    expect(failure.details?.fields).toEqual(["faceVector"]);
    expect((await storedSubscription(subscriptionId)).status).toBe("active");
  });
});

describe("§9.1 — the reason gate and the wrong shapes", () => {
  it("I1: a PATCH without a reason answers 422 reason_required and writes nothing", async () => {
    // Arrange
    const tenantId = await seedTenant("op149-reason");
    const subscriptionId = await seedSubscription({ tenantId });

    // Act
    const response = await patchSubscription(
      adminRequest(`/api/v1/admin/subscriptions/${subscriptionId}`, {
        method: "PATCH",
        cookie: admin.cookie,
        body: { status: "downgraded" },
      })
    );
    const failure = await errorOf(response.clone());

    // Assert
    expect(response.status).toBe(422);
    expect(failure.code).toBe("reason_required");
    expect((await storedSubscription(subscriptionId)).status).toBe("active");
    expect(await app.db.collection(COLLECTIONS.auditLogs).countDocuments({})).toBe(0);
  });

  it("I1: a PATCH with a non-integer pendingDueMinor answers 422 validation_failed and writes nothing", async () => {
    // Arrange
    const tenantId = await seedTenant("op149-float-patch");
    const subscriptionId = await seedSubscription({ tenantId });

    // Act
    const response = await patchSubscription(
      adminRequest(`/api/v1/admin/subscriptions/${subscriptionId}`, {
        method: "PATCH",
        cookie: admin.cookie,
        body: { pendingDueMinor: 499.5, reason: "rounding fix" },
      })
    );
    const failure = await errorOf(response.clone());

    // Assert
    expect(response.status).toBe(422);
    expect(failure.code).toBe("validation_failed");
    expect((await storedSubscription(subscriptionId)).pendingDueMinor).toBe(0);
  });

  it("I1: a PATCH on an unknown subscription answers 404 not_found", async () => {
    // Act
    const response = await patchSubscription(
      adminRequest(`/api/v1/admin/subscriptions/${new ObjectId().toHexString()}`, {
        method: "PATCH",
        cookie: admin.cookie,
        body: { status: "past_due", reason: "incident" },
      })
    );

    // Assert
    expect(response.status).toBe(404);
    expectContractResponse(response, await response.clone().json());
    expect((await errorOf(response.clone())).code).toBe("not_found");
  });
});

describe("§9.7 — the writable fields apply and are audited", () => {
  it("I1: a status move appends statusHistory with actor admin and one audit row", async () => {
    // Arrange
    const tenantId = await seedTenant("op149-status-move");
    const subscriptionId = await seedSubscription({ tenantId });
    const grace = new Date("2026-12-24T00:00:00.000Z");

    // Act
    const response = await patchSubscription(
      adminRequest(`/api/v1/admin/subscriptions/${subscriptionId}`, {
        method: "PATCH",
        cookie: admin.cookie,
        body: { status: "past_due", gracePeriodEndsAt: grace, reason: "mandate failed at bank" },
      })
    );
    const served = await readJson<Record<string, unknown>>(response.clone());

    // Assert — the wire, the stored row, the history entry and the audit row.
    expect(response.status).toBe(200);
    expectContractResponse(response, await response.clone().json());
    expect(served.id).toBe(subscriptionId);
    expect(served.status).toBe("past_due");
    // §0.15: the served row is projected — the driver's `_id` and the routing
    // `externalRefs` stay internal (`externalRefs` is on the always-forbidden
    // list, which `expectContractResponse` also enforces).
    expect(served).not.toHaveProperty("_id");
    expect(served).not.toHaveProperty("externalRefs");

    const stored = await storedSubscription(subscriptionId);
    expect(stored.status).toBe("past_due");
    expect(stored.gracePeriodEndsAt).toEqual(grace);
    const history = stored.statusHistory as ReadonlyArray<Record<string, unknown>>;
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      from: "active",
      to: "past_due",
      actor: "admin",
      reason: "mandate failed at bank",
    });

    const audits = await app.db.collection(COLLECTIONS.auditLogs).find({}).toArray();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: expect.stringMatching(/^admin\./),
      target: { kind: "subscription", id: subscriptionId },
      reason: "mandate failed at bank",
    });
  });

  it("I6: with tenant content seeded, a PATCH changes only subscriptions and audit_logs", async () => {
    // Arrange — a tenant that owns events, images, assets and matches.
    const tenantId = await seedTenant("op149-c6-diff");
    const subscriptionId = await seedSubscription({ tenantId });
    await seedTenantContent(tenantId);
    const before = await snapshotDatabase();

    // Act
    const response = await patchSubscription(
      adminRequest(`/api/v1/admin/subscriptions/${subscriptionId}`, {
        method: "PATCH",
        cookie: admin.cookie,
        body: { activePlanKey: "free", status: "downgraded", reason: "Enterprise cancelled" },
      })
    );

    // Assert — the whole-database diff is the pin: any write outside these two
    // collections is named by this assertion, including every content row.
    expect(response.status).toBe(200);
    const after = await snapshotDatabase();
    expect(changedCollections(before, after)).toEqual(["audit_logs", "subscriptions"]);
  });
});

describe("§9.7 — the dunning-cohort read", () => {
  it("I1: the list serves a page of rows with ids and no _id, filtered by status", async () => {
    // Arrange — one past_due row and one active row in different tenants.
    const dueTenant = await seedTenant("op149-list-due");
    const paidTenant = await seedTenant("op149-list-paid");
    const dueId = await seedSubscription({
      tenantId: dueTenant,
      status: "past_due",
      gracePeriodEndsAt: new Date("2026-12-09T00:00:00.000Z"),
    });
    await seedSubscription({ tenantId: paidTenant });

    // Act
    const response = await listSubscriptions(
      adminRequest("/api/v1/admin/subscriptions?status=past_due", {
        method: "GET",
        cookie: admin.cookie,
      })
    );
    const served = await readJson<{
      data: Array<Record<string, unknown>>;
      page: { limit: number; hasMore: boolean; nextCursor: string | null };
    }>(response.clone());

    // Assert
    expect(response.status).toBe(200);
    expectContractResponse(response, await response.clone().json());
    expect(served.data).toHaveLength(1);
    expect(served.data[0]?.id).toBe(dueId);
    expect(served.data[0]?.status).toBe("past_due");
    expect(served.data[0]).not.toHaveProperty("_id");
    expect(served.data[0]).not.toHaveProperty("externalRefs");
    expect(served.page.limit).toBeGreaterThan(0);
    expect(served.page.hasMore).toBe(false);
  });

  it("I1: graceEndingBefore selects only the rows whose grace ends before the instant", async () => {
    // Arrange — two past_due rows, one inside the window and one after it.
    const soonTenant = await seedTenant("op149-grace-soon");
    const laterTenant = await seedTenant("op149-grace-later");
    const soonId = await seedSubscription({
      tenantId: soonTenant,
      status: "past_due",
      gracePeriodEndsAt: new Date("2026-12-09T00:00:00.000Z"),
    });
    await seedSubscription({
      tenantId: laterTenant,
      status: "past_due",
      gracePeriodEndsAt: new Date("2026-12-20T00:00:00.000Z"),
    });

    // Act
    const response = await listSubscriptions(
      adminRequest(`/api/v1/admin/subscriptions?graceEndingBefore=${FILTER_AT}`, {
        method: "GET",
        cookie: admin.cookie,
      })
    );
    const served = await readJson<{ data: Array<Record<string, unknown>> }>(response.clone());

    // Assert
    expect(response.status).toBe(200);
    expect(served.data.map((row) => row.id)).toEqual([soonId]);
  });

  it("I1: planKey selects only the rows on that plan", async () => {
    // Arrange
    const starterTenant = await seedTenant("op149-plan-starter");
    const enterpriseTenant = await seedTenant("op149-plan-enterprise");
    const enterpriseId = await seedSubscription({
      tenantId: enterpriseTenant,
      subscribedPlanKey: "enterprise",
      activePlanKey: "enterprise",
    });
    await seedSubscription({ tenantId: starterTenant });

    // Act
    const response = await listSubscriptions(
      adminRequest("/api/v1/admin/subscriptions?planKey=enterprise", {
        method: "GET",
        cookie: admin.cookie,
      })
    );
    const served = await readJson<{ data: Array<Record<string, unknown>> }>(response.clone());

    // Assert
    expect(response.status).toBe(200);
    expect(served.data.map((row) => row.id)).toEqual([enterpriseId]);
  });
});

describe("I4 — a manual credit is an integer, append-only ledger row", () => {
  it("I4: a credit with a float amount answers 422 and writes no ledger row", async () => {
    // Arrange
    const tenantId = await seedTenant("op149-credit-float");
    const subscriptionId = await seedSubscription({ tenantId });

    // Act
    const response = await creditSubscription(
      adminRequest(`/api/v1/admin/subscriptions/${subscriptionId}/credit`, {
        method: "POST",
        cookie: admin.cookie,
        body: { amountMinor: 12.5, reason: "goodwill gesture" },
      })
    );
    const failure = await errorOf(response.clone());

    // Assert
    expect(response.status).toBe(422);
    expect(failure.code).toBe("validation_failed");
    expect(await app.db.collection(COLLECTIONS.billingTransactions).countDocuments({})).toBe(0);
  });

  it("I4: a credit with an integer amount writes one succeeded credit row and leaves the subscription alone", async () => {
    // Arrange
    const tenantId = await seedTenant("op149-credit-ok");
    const subscriptionId = await seedSubscription({ tenantId });
    const before = JSON.stringify(await storedSubscription(subscriptionId));

    // Act
    const response = await creditSubscription(
      adminRequest(`/api/v1/admin/subscriptions/${subscriptionId}/credit`, {
        method: "POST",
        cookie: admin.cookie,
        body: { amountMinor: 49900, reason: "service credit for the outage" },
      })
    );
    const served = await readJson<Record<string, unknown>>(response.clone());

    // Assert — the ledger row is the whole effect.
    expect(response.status).toBe(201);
    expectContractResponse(response, await response.clone().json());
    expect(served).toMatchObject({ kind: "credit", amountMinor: 49900, status: "succeeded" });
    expect(served).not.toHaveProperty("_id");
    expect(served).not.toHaveProperty("externalRefs");

    const ledger = await app.db.collection(COLLECTIONS.billingTransactions).find({}).toArray();
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({
      tenantId,
      kind: "credit",
      amountMinor: 49900,
      currency: "INR",
      status: "succeeded",
    });
    expect(typeof ledger[0]?.idempotencyKey).toBe("string");
    expect(String(ledger[0]?.subscriptionId)).toBe(subscriptionId);
    expect(JSON.stringify(await storedSubscription(subscriptionId))).toBe(before);
    expect(await app.db.collection(COLLECTIONS.auditLogs).countDocuments({})).toBe(1);
  });
});

describe("§9.1 — the admin label on the highest-risk write", () => {
  it("I1: an unauthenticated PATCH answers 401 authentication_required", async () => {
    // Arrange
    const subscriptionId = await seedSubscription({ tenantId: await seedTenant("op149-401") });

    // Act
    const response = await patchSubscription(
      adminRequest(`/api/v1/admin/subscriptions/${subscriptionId}`, {
        method: "PATCH",
        body: { status: "past_due", reason: "incident" },
      })
    );

    // Assert
    expect(response.status).toBe(401);
    expectContractResponse(response, await response.clone().json());
    expect((await errorOf(response.clone())).code).toBe("authentication_required");
  });

  it("I1: a signed-in non-admin's PATCH answers 403 forbidden naming the admin role", async () => {
    // Arrange — a real signed-in client, never a placeholder cookie.
    const client = await app.signIn(makeIdentity("op149-non-admin"));
    const subscriptionId = await seedSubscription({ tenantId: await seedTenant("op149-403") });

    // Act
    const response = await patchSubscription(
      adminRequest(`/api/v1/admin/subscriptions/${subscriptionId}`, {
        method: "PATCH",
        cookie: client.cookie,
        body: { status: "past_due", reason: "incident" },
      })
    );
    const failure = await errorOf(response.clone());

    // Assert
    expect(response.status).toBe(403);
    expect(failure.code).toBe("forbidden");
    expect(failure.details?.requiredRole).toBe("admin");
  });
});
