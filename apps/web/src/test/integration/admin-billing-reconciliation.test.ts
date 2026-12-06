import { ObjectId } from "mongodb";
import { http, HttpResponse } from "msw";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The outbox is where `admin.billing.manual_review` lands, and every `emitDomainEvent`
 * schedules its fan-out through `next/server`'s `after`. The mock is hoisted so the
 * outbox module binds to it on import; nothing drains it, because these cases assert
 * the **stored** row (§20.2) rather than the delivery.
 */
const afterMock = vi.hoisted(() => vi.fn<(callback: () => unknown) => void>());

vi.mock("next/server", () => ({ after: afterMock }));

import { GET as reconcileBilling } from "@/app/api/v1/admin/billing/reconciliation/route";
import { COLLECTIONS } from "@/server/db/collections";

import {
  makeCashfreeSubscriptionStatusResponse,
  TEST_CASHFREE_WEBHOOK_SECRET,
} from "../factories/payment";
import { makeSubscriptionRef, makeSubscriptionRow } from "../factories/subscription-row";
import { startTestApp, type TestApp } from "../helpers/authed-app";
import { adminRequest, signInPlatformAdmin, type AdminCaller } from "../helpers/admin-session";
import { expectContractResponse } from "../helpers/contract-response";
import { MONGO_READY_HOOK_TIMEOUT_MS } from "../helpers/db";
import { server } from "./setup";

/**
 * I5 — the reconciliation read reports provider divergence and pages an operator
 * once per divergent subscription (OP-149 §7, contract §9.7/§10.2; schema §14.3,
 * §20.2).
 *
 * §9.7's last row is *"`GET /admin/billing/reconciliation?from=&to=`: our state
 * vs. provider state; mismatches emit `admin.billing.manual_review`"*. Two things
 * make that sentence a test rather than a description:
 *
 *   - the comparison is against the **provider**, so the fixture has to reach a
 *     real adapter call — the Cashfree `fetchStatus` request (§11.1) behind MSW —
 *     and a mismatch is what the provider answers, not what the seed says;
 *   - the escalation is **one** event per divergent subscription. Two rows, one
 *     divergent: one `admin.billing.manual_review`. A route that emitted per row
 *     scanned, or per field, would page the on-call operator twice for one
 *     incident — and `admin.billing.manual_review` is a `platform_ops` alert
 *     (contract §7.6), i.e. a phone, not a feed.
 *
 * A provider that cannot be reached is the classic false positive here: it must
 * be reported as unavailable and must **not** raise the alert, or a provider
 * outage pages the operator about every subscription at once.
 *
 * ## Contract expected of the implementation
 *
 * ```ts
 * @/app/api/v1/admin/billing/reconciliation/route
 *   GET?from=&to= -> 200 {
 *     from, to,
 *     checked,                    // subscriptions the provider was asked about
 *     skipped,                    // live rows with no provider ref (manual deals)
 *     mismatches: [{ subscriptionId, tenantId, fields, ourStatus, providerStatus }],
 *     unavailable: [{ subscriptionId, reason: "provider_error" }],
 *   }
 * ```
 *
 * - the window applies to the stored `updatedAt`, inclusive of `from` and `to`;
 * - a row is in scope when it has a `kind: "subscription"` provider ref on its
 *   `externalRefs`; a manual/invoice row (no ref) is counted in `skipped` and
 *   never handed to `fetchStatus`;
 * - the diverging axes come from the pure `reconciliationDiff` (U2):
 *   `fields` is `["status"]`, `["mandateStatus"]` or both, ascending;
 * - **one** `admin.billing.manual_review` domain event per row whose `status`
 *   diverges — `subjectRef: {kind: "subscription", id}` and the row's own
 *   `tenantId` — and none for a mandate-only drift or an unavailable fetch;
 * - a failed `fetchStatus` is a reported fact, never a 500: the read still
 *   answers `200` with the other rows, and the failed id is listed in
 *   `unavailable`.
 *
 * ## Assumptions recorded in ADR-1017
 *
 * - A mandate-only drift is reported in `mismatches` but does **not** emit
 *   `admin.billing.manual_review`, mirroring the shipped `billing-reconcile`
 *   cron's rule that a mandate-only drift "stays resolvable and silent"
 *   (`server/billing/jobs/billing-reconcile.ts`). The admin view is the only
 *   place it surfaces, so the operator can still see it.
 * - `reason: "provider_error"` is the one unavailable reason this pack pins; the
 *   contract does not enumerate the field, and a second value would be invented
 *   here rather than specified.
 */

/** The vendor ids the two seeded rows carry. */
const ACTIVE_VENDOR_ID = "sub_op149_active";
const CANCELLED_VENDOR_ID = "sub_op149_cancelled";

/** The Cashfree status endpoint the route fetches through (§11.1). */
const CASHFREE_STATUS_URL = "https://sandbox.cashfree.com/pg/subscriptions/:subscriptionId";

/** The reconciliation window, wide enough to cover the seeded `updatedAt`. */
const FROM = "2026-12-01T00:00:00.000Z";
const TO = "2026-12-31T00:00:00.000Z";

/** The payments selection this suite reaches the provider seam with. */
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
  app = await startTestApp({ prefix: "op149-recon", env: PAYMENTS_ENV });
  admin = await signInPlatformAdmin(app, "op149-recon-admin");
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
      COLLECTIONS.auditLogs,
      COLLECTIONS.domainEvents,
    ].map((name) => app.db.collection(name).deleteMany({}))
  );
});

/** Read a response body as a shape the case asserts on. */
async function readJson<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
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

/** Seed one `active` subscription on a Cashfree ref and answer its hex id. */
async function seedRefSubscription(tenantId: string, vendorId: string): Promise<string> {
  const row = makeSubscriptionRow({
    tenantId,
    status: "active",
    externalRefs: [makeSubscriptionRef(vendorId)],
  });
  await app.db.collection(COLLECTIONS.subscriptions).insertOne({ ...row });
  return row._id.toHexString();
}

/** The one `admin.billing.manual_review` row the outbox holds, if any. */
async function manualReviewEvents(): Promise<Array<Record<string, unknown>>> {
  const rows = await app.db
    .collection(COLLECTIONS.domainEvents)
    .find({ eventKey: "admin.billing.manual_review" })
    .sort({ _id: 1 })
    .toArray();
  return rows;
}

/** Answer each vendor id with its own vendor status, and count the calls. */
function answerPerVendor(statusByVendor: ReadonlyMap<string, string>): {
  readonly calls: () => number;
} {
  let calls = 0;
  server.use(
    http.get(CASHFREE_STATUS_URL, ({ params }) => {
      calls += 1;
      const vendorId = String(params.subscriptionId);
      const status = statusByVendor.get(vendorId);
      if (status === undefined) {
        return new HttpResponse(null, { status: 404 });
      }
      return HttpResponse.json(
        makeCashfreeSubscriptionStatusResponse({
          subscription_id: vendorId,
          subscription_status: status,
        })
      );
    })
  );
  return { calls: () => calls };
}

/** The reconciliation read's wire body. */
interface ReconciliationBody {
  readonly from: string;
  readonly to: string;
  readonly checked: number;
  readonly skipped: number;
  readonly mismatches: ReadonlyArray<{
    readonly subscriptionId: string;
    readonly tenantId: string;
    readonly fields: readonly string[];
    readonly ourStatus: string;
    readonly providerStatus: string;
  }>;
  readonly unavailable: ReadonlyArray<{
    readonly subscriptionId: string;
    readonly reason: string;
  }>;
}

/** Call the reconciliation read for the suite's window. */
async function reconcile(): Promise<{
  readonly response: Response;
  readonly body: ReconciliationBody;
}> {
  const response = await reconcileBilling(
    adminRequest(`/api/v1/admin/billing/reconciliation?from=${FROM}&to=${TO}`, {
      method: "GET",
      cookie: admin.cookie,
    })
  );
  const body = await readJson<ReconciliationBody>(response.clone());
  return { response, body };
}

describe("I5 — a provider mismatch pages the operator exactly once", () => {
  it("I5: one divergent subscription of two yields one mismatch and one manual_review event", async () => {
    // Arrange — two paid-up rows; the provider says one of them was cancelled.
    const activeTenant = await seedTenant("op149-recon-active");
    const cancelledTenant = await seedTenant("op149-recon-cancelled");
    const activeId = await seedRefSubscription(activeTenant, ACTIVE_VENDOR_ID);
    const cancelledId = await seedRefSubscription(cancelledTenant, CANCELLED_VENDOR_ID);
    const provider = answerPerVendor(
      new Map([
        [ACTIVE_VENDOR_ID, "ACTIVE"],
        [CANCELLED_VENDOR_ID, "CANCELLED"],
      ])
    );

    // Act
    const { response, body } = await reconcile();

    // Assert — the read reports one mismatch, named, with both statuses.
    // Cashfree's `CANCELLED` normalizes to `{status: "cancelled", mandateStatus:
    // "revoked"}` (the adapter's STATUS_TABLE), so **both** axes diverge from
    // our live `{active, active}` row and `fields` names both, ascending.
    expect(response.status).toBe(200);
    expectContractResponse(response, await response.clone().json());
    expect(body.checked).toBe(2);
    expect(body.mismatches).toHaveLength(1);
    expect(body.mismatches[0]).toMatchObject({
      subscriptionId: cancelledId,
      tenantId: cancelledTenant,
      fields: ["mandateStatus", "status"],
      ourStatus: "active",
      providerStatus: "cancelled",
    });
    expect(body.mismatches[0]?.subscriptionId).not.toBe(activeId);
    expect(provider.calls()).toBe(2);

    // Assert — exactly one escalation, addressed to the divergent subscription.
    const events = await manualReviewEvents();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      tenantId: cancelledTenant,
      subjectRef: { kind: "subscription", id: cancelledId },
    });
  });

  it("I5: an all-matching window answers no mismatch and emits no event", async () => {
    // Arrange — both rows agreed by the provider: the negative control.
    await seedRefSubscription(await seedTenant("op149-recon-ok-a"), ACTIVE_VENDOR_ID);
    await seedRefSubscription(await seedTenant("op149-recon-ok-b"), CANCELLED_VENDOR_ID);
    answerPerVendor(
      new Map([
        [ACTIVE_VENDOR_ID, "ACTIVE"],
        [CANCELLED_VENDOR_ID, "ACTIVE"],
      ])
    );

    // Act
    const { response, body } = await reconcile();

    // Assert
    expect(response.status).toBe(200);
    expect(body.checked).toBe(2);
    expect(body.mismatches).toEqual([]);
    expect(await manualReviewEvents()).toHaveLength(0);
  });
});

describe("I5 — a provider that cannot be reached is not a page", () => {
  it("I5: a failed fetchStatus is reported as unavailable and emits no manual_review", async () => {
    // Arrange — the provider answers 500 for both rows.
    const firstTenant = await seedTenant("op149-recon-down-a");
    const secondTenant = await seedTenant("op149-recon-down-b");
    const firstId = await seedRefSubscription(firstTenant, ACTIVE_VENDOR_ID);
    const secondId = await seedRefSubscription(secondTenant, CANCELLED_VENDOR_ID);
    server.use(http.get(CASHFREE_STATUS_URL, () => new HttpResponse(null, { status: 500 })));

    // Act
    const { response, body } = await reconcile();

    // Assert — the read succeeds, the failures are facts, nothing is escalated.
    expect(response.status).toBe(200);
    expect(body.checked).toBe(2);
    expect(body.mismatches).toEqual([]);
    expect(body.unavailable.map((row) => row.subscriptionId).sort()).toEqual(
      [firstId, secondId].sort()
    );
    expect(body.unavailable.every((row) => row.reason === "provider_error")).toBe(true);
    expect(await manualReviewEvents()).toHaveLength(0);
  });

  it("I5: a manual row with no provider ref is skipped, never fetched", async () => {
    // Arrange — an Enterprise deal signed on paper, beside one provider row.
    const manualTenant = await seedTenant("op149-recon-manual");
    const providerTenant = await seedTenant("op149-recon-provider");
    const manual = makeSubscriptionRow({ tenantId: manualTenant, paymentMethodKind: "invoice" });
    await app.db.collection(COLLECTIONS.subscriptions).insertOne({ ...manual });
    await seedRefSubscription(providerTenant, ACTIVE_VENDOR_ID);
    const provider = answerPerVendor(new Map([[ACTIVE_VENDOR_ID, "ACTIVE"]]));

    // Act
    const { response, body } = await reconcile();

    // Assert — one row checked, one skipped: a manual deal has nothing to fetch.
    expect(response.status).toBe(200);
    expect(body.checked).toBe(1);
    expect(body.skipped).toBe(1);
    expect(body.mismatches).toEqual([]);
    expect(provider.calls()).toBe(1);
  });
});
