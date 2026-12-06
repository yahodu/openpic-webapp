import { ObjectId } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `next/server`'s `after` is the seam every deferred projection and the outbox fan-out
 * schedule through (§10.1 step 5/6). The mock is hoisted above the module graph so
 * the modules bind to it on import; nothing drains it here, because these cases
 * assert the **stored** effects rather than the deferred ones.
 */
const afterMock = vi.hoisted(() => vi.fn<(callback: () => unknown) => void>());

vi.mock("next/server", () => ({ after: afterMock }));

import { POST as replayWebhook } from "@/app/api/v1/admin/webhook-events/[eventId]/replay/route";
import { GET as listWebhookEvents } from "@/app/api/v1/admin/webhook-events/route";
import { COLLECTIONS } from "@/server/db/collections";

import { makeCashfreeWebhookBody, TEST_CASHFREE_WEBHOOK_SECRET } from "../factories/payment";
import { makeSubscriptionRef, makeSubscriptionRow } from "../factories/subscription-row";
import { startTestApp, type TestApp } from "../helpers/authed-app";
import { adminRequest, signInPlatformAdmin, type AdminCaller } from "../helpers/admin-session";
import { expectContractResponse } from "../helpers/contract-response";
import { MONGO_READY_HOOK_TIMEOUT_MS } from "../helpers/db";

/**
 * I3 — the webhook inbox and the replay (OP-149 §5–§6, contract §9.7/§10.1;
 * schema §18.4, §14.4).
 *
 * §9.7 gives the operator two sentences and both are about not making things
 * worse during an incident:
 *
 *   - `GET /admin/webhook-events?provider=&processed=false&cursor=` is *"the
 *     webhook inbox"* — and the inbox is the one read where a raw provider
 *     payload is deliberately visible (schema §18.4 stores `rawPayload` for
 *     exactly this, and §0.15's never-return list is about responses, not about
 *     the store);
 *   - `POST /admin/webhook-events/{id}/replay` *"re-projects a stored raw
 *     payload. **Idempotent by construction.**"*
 *
 * "Idempotent by construction" is the load-bearing phrase: the projection's
 * ledger row carries a deterministic `idempotencyKey` and the subscription
 * carries the provider-event watermark (§14.4, §10.1 step 6), so re-playing one
 * inbox row must not put a second `billing_transactions` row behind one payment.
 * A replay endpoint that wrote its own ledger row — or that re-ran the adapter
 * *and* the ledger insert outside the projection — would double-charge the
 * customer's books on the second click, which is the exact incident the operator
 * is trying to fix.
 *
 * So I3 replays the same applied row twice and counts rows. It is a *count*
 * assertion on purpose: the first replay must apply (the row is real work), and
 * the second must find nothing to do.
 *
 * ## Contract expected of the implementation
 *
 * ```ts
 * @/app/api/v1/admin/webhook-events/route
 *   GET?provider=&processed=false&cursor=
 *     -> 200 { data: InboxRow[], page: { nextCursor, hasMore, limit } }
 * @/app/api/v1/admin/webhook-events/[eventId]/replay/route
 *   POST({ reason }) -> 200 { id, processResult: "applied" | "ignored" }
 * ```
 *
 * - an inbox row serves `id` (hex), `provider`, `eventType`, `providerEventId`,
 *   `receivedAt`, `processedAt`, `processResult` and `rawPayload` — the payload
 *   verbatim, as stored — and **never** `_id` (§0.15, the shared scan);
 * - `?processed=false` excludes rows the projection already applied, and
 *   `?provider=` narrows to one provider;
 * - the replay requires a `reason` (§9.1: financially material) — `422
 *   reason_required` and no projection runs;
 * - an id that names no row, or a segment that is not a 24-hex id, is `404
 *   not_found`;
 * - the replay delegates to the shipped projection (`projectProviderWebhookEvent`)
 *   rather than to a second applier: one payment event yields one `charge` /
 *   `succeeded` ledger row however many times it is replayed, and the row's
 *   `rawPayloadRef` points at the inbox row (§14.4 — a reference, not a copy).
 *
 * ## Assumptions recorded in ADR-1017
 *
 * - The suite runs the **Cashfree** adapter (§11.1's shipped production
 *   selection) with the body built by the shared `makeCashfreeWebhookBody`
 *   factory, because the projection refuses a row whose `provider` is not the
 *   configured one. No network is reached: the replay parses the stored payload.
 * - `200` (not `202`) is pinned for the replay: §9.7 asks for a re-projection,
 *   and the projection is synchronous inside the request — the deferred half
 *   belongs to the inbound webhook route, not to the operator's retry.
 */

/** The vendor subscription id the seeded row and the webhook body share. */
const VENDOR_SUBSCRIPTION_ID = "sub_op149_001";

/** The payment id carried by the webhook body. */
const VENDOR_PAYMENT_ID = "op149_pay_001";

/** The provider instant the replayed event carries. */
const EVENT_TIME = "2026-12-02T10:00:00.000Z";

/** A period end in the past, so the projection's extension is observable. */
const STALE_PERIOD_END = new Date("2026-11-01T00:00:00.000Z");

/** The payments selection this suite drives the projection seams with. */
const PAYMENTS_ENV: Record<string, string> = {
  PAYMENT_PROVIDER: "cashfree",
  CASHFREE_CLIENT_ID: "test-client-id",
  CASHFREE_CLIENT_SECRET: "test-client-secret",
  CASHFREE_API_VERSION: "2025-01-01",
  CASHFREE_WEBHOOK_SECRET: TEST_CASHFREE_WEBHOOK_SECRET,
};

let app: TestApp;
let admin: AdminCaller;

beforeAll(async () => {
  app = await startTestApp({ prefix: "op149-inbox", env: PAYMENTS_ENV });
  admin = await signInPlatformAdmin(app, "op149-inbox-admin");
}, MONGO_READY_HOOK_TIMEOUT_MS);

afterAll(async () => {
  await app.cleanup();
});

beforeEach(async () => {
  afterMock.mockClear();
  await Promise.all(
    [
      COLLECTIONS.tenants,
      COLLECTIONS.subscriptions,
      COLLECTIONS.billingTransactions,
      COLLECTIONS.providerWebhookEvents,
      COLLECTIONS.auditLogs,
      COLLECTIONS.domainEvents,
    ].map((name) => app.db.collection(name).deleteMany({}))
  );
});

/** The §0.6 failure envelope, as these cases read it. */
interface ErrorBody {
  readonly error: { readonly code: string };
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

/** Seed the live subscription the webhook body addresses, and answer its id. */
async function seedRefSubscription(tenantId: string): Promise<string> {
  const row = makeSubscriptionRow({
    tenantId,
    status: "past_due",
    pendingDueMinor: 49900,
    currentPeriodEnd: STALE_PERIOD_END,
    externalRefs: [makeSubscriptionRef(VENDOR_SUBSCRIPTION_ID)],
  });
  await app.db.collection(COLLECTIONS.subscriptions).insertOne({ ...row });
  return row._id.toHexString();
}

/** A signed, well-formed `SUBSCRIPTION_PAYMENT_SUCCESS` raw body (§10.1.2). */
function paymentSucceededBody(): string {
  return makeCashfreeWebhookBody("SUBSCRIPTION_PAYMENT_SUCCESS", {
    subscriptionDetails: { subscription_id: VENDOR_SUBSCRIPTION_ID, subscription_status: "ACTIVE" },
    eventTime: EVENT_TIME,
    extraData: {
      payment_id: `ab-${VENDOR_PAYMENT_ID}`,
      cf_payment_id: VENDOR_PAYMENT_ID,
      payment_type: "CHARGE",
      payment_status: "SUCCESS",
      payment_amount: 499,
      payment_currency: "INR",
    },
  });
}

/** One stored `providerWebhookEvents` row, as the inbound route writes it (§18.4). */
interface StoredInboxRow {
  readonly _id: ObjectId;
  readonly processedAt: Date | null;
  readonly processResult: string | null;
}

/** Seed an inbox row carrying the payment body; answer its stored id. */
async function seedInboxRow(
  processed: boolean,
  receivedAt = new Date("2026-12-02T10:00:30.000Z")
): Promise<StoredInboxRow> {
  const rawPayload = JSON.parse(paymentSucceededBody()) as unknown;
  const _id = new ObjectId();
  await app.db.collection(COLLECTIONS.providerWebhookEvents).insertOne({
    _id,
    provider: "cashfree",
    env: "sandbox",
    eventType: "payment_succeeded",
    providerEventId: null,
    payloadHash: `sha256:op149-${processed ? "applied" : "pending"}`,
    signatureValid: true,
    rawPayload,
    receivedAt,
    processedAt: processed ? new Date("2026-12-02T10:02:00.000Z") : null,
    processResult: processed ? "applied" : null,
    processError: null,
    expireAt: new Date("2027-03-02T10:00:00.000Z"),
  });
  return {
    _id,
    processedAt: processed ? new Date("2026-12-02T10:02:00.000Z") : null,
    processResult: processed ? "applied" : null,
  };
}

/** The stored ledger rows, oldest first. */
async function ledgerRows(): Promise<Array<Record<string, unknown>>> {
  const rows = await app.db
    .collection(COLLECTIONS.billingTransactions)
    .find({})
    .sort({ _id: 1 })
    .toArray();
  return rows;
}

describe("§9.7 — the webhook inbox read", () => {
  it("I3: the inbox serves rawPayload and no _id, and processed=false hides an applied row", async () => {
    // Arrange — one applied row and one the projection never reached.
    const applied = await seedInboxRow(true);
    const pending = await seedInboxRow(false, new Date("2026-12-02T10:05:00.000Z"));

    // Act
    const response = await listWebhookEvents(
      adminRequest("/api/v1/admin/webhook-events?provider=cashfree&processed=false", {
        method: "GET",
        cookie: admin.cookie,
      })
    );
    const served = await readJson<{
      data: Array<Record<string, unknown>>;
      page: { limit: number; hasMore: boolean; nextCursor: string | null };
    }>(response.clone());

    // Assert — the inbox is the one admin read whose body is scanned with the
    // `admin` profile: `rawPayload` is legitimate for this audience (§0.15,
    // schema §18.4) and `_id` is not.
    expect(response.status).toBe(200);
    expectContractResponse(response, await response.clone().json(), "admin");
    expect(served.data.map((row) => row.id)).toEqual([pending._id.toHexString()]);
    expect(served.data[0]?.id).not.toBe(applied._id.toHexString());
    expect(served.data[0]).not.toHaveProperty("_id");
    expect(served.data[0]?.rawPayload).toEqual(JSON.parse(paymentSucceededBody()));
    expect(served.data[0]?.processedAt).toBeNull();
    expect(served.page.hasMore).toBe(false);
  });
});

describe("I3 — a replay never double-applies", () => {
  it("I3: replaying an applied webhook twice writes exactly one billingTransactions row", async () => {
    // Arrange — a live subscription waiting on the missed payment webhook.
    const tenantId = await seedTenant("op149-replay");
    const subscriptionId = await seedRefSubscription(tenantId);
    const inbox = await seedInboxRow(true);
    expect(await ledgerRows()).toHaveLength(0);

    // Act — the first replay is real work: it applies the missed charge.
    const first = await replayWebhook(
      adminRequest(`/api/v1/admin/webhook-events/${inbox._id.toHexString()}/replay`, {
        method: "POST",
        cookie: admin.cookie,
        body: { reason: "customer paid, webhook never arrived" },
      })
    );
    expect(first.status).toBe(200);
    expectContractResponse(first, await first.clone().json());
    const applied = await ledgerRows();
    expect(applied).toHaveLength(1);
    expect(applied[0]).toMatchObject({
      tenantId,
      kind: "charge",
      status: "succeeded",
      amountMinor: 49900,
      currency: "INR",
    });
    expect(String(applied[0]?.rawPayloadRef)).toBe(inbox._id.toHexString());
    expect(String(applied[0]?.subscriptionId)).toBe(subscriptionId);

    // Act — the operator's second click, and a third, on the same row.
    const second = await replayWebhook(
      adminRequest(`/api/v1/admin/webhook-events/${inbox._id.toHexString()}/replay`, {
        method: "POST",
        cookie: admin.cookie,
        body: { reason: "second click" },
      })
    );
    const third = await replayWebhook(
      adminRequest(`/api/v1/admin/webhook-events/${inbox._id.toHexString()}/replay`, {
        method: "POST",
        cookie: admin.cookie,
        body: { reason: "third click" },
      })
    );

    // Assert — the pin: still one row, one charge, one payment.
    expect(second.status).toBe(200);
    expect(third.status).toBe(200);
    expect(await ledgerRows()).toHaveLength(1);
  });

  it("I3: a replay applies the missed event to the subscription (past_due returns to active)", async () => {
    // Arrange — the broken state the operator is fixing.
    const tenantId = await seedTenant("op149-replay-state");
    const subscriptionId = await seedRefSubscription(tenantId);
    const inbox = await seedInboxRow(true);

    // Act
    const response = await replayWebhook(
      adminRequest(`/api/v1/admin/webhook-events/${inbox._id.toHexString()}/replay`, {
        method: "POST",
        cookie: admin.cookie,
        body: { reason: "webhook dropped during the provider incident" },
      })
    );

    // Assert — the stored consequence, not the response's own words.
    expect(response.status).toBe(200);
    const stored = await app.db
      .collection(COLLECTIONS.subscriptions)
      .findOne({ _id: new ObjectId(subscriptionId) });
    expect(stored).toMatchObject({ status: "active", pendingDueMinor: 0 });
    expect((stored?.currentPeriodEnd as Date).getTime()).toBeGreaterThan(
      STALE_PERIOD_END.getTime()
    );
    const row = await app.db
      .collection(COLLECTIONS.providerWebhookEvents)
      .findOne({ _id: inbox._id });
    expect(row).toMatchObject({ processResult: "applied", processError: null });
  });

  it("I3: a replay without a reason answers 422 reason_required and applies nothing", async () => {
    // Arrange
    const tenantId = await seedTenant("op149-replay-reason");
    await seedRefSubscription(tenantId);
    const inbox = await seedInboxRow(true);

    // Act
    const response = await replayWebhook(
      adminRequest(`/api/v1/admin/webhook-events/${inbox._id.toHexString()}/replay`, {
        method: "POST",
        cookie: admin.cookie,
        body: {},
      })
    );

    // Assert
    expect(response.status).toBe(422);
    expectContractResponse(response, await response.clone().json());
    expect((await errorOf(response.clone())).code).toBe("reason_required");
    expect(await ledgerRows()).toHaveLength(0);
  });

  it("I3: a replay of an id that names no row answers 404 not_found", async () => {
    // Act
    const response = await replayWebhook(
      adminRequest(`/api/v1/admin/webhook-events/${new ObjectId().toHexString()}/replay`, {
        method: "POST",
        cookie: admin.cookie,
        body: { reason: "incident recovery" },
      })
    );

    // Assert
    expect(response.status).toBe(404);
    expect((await errorOf(response.clone())).code).toBe("not_found");
  });
});
