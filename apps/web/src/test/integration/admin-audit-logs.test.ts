import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { GET as listAuditLogs } from "@/app/api/v1/admin/audit-logs/route";
import { COLLECTIONS } from "@/server/db/collections";

import { makeAuditLogDocument } from "../factories/audit-log";
import { makeIdentity, startTestApp, type SignedInUser, type TestApp } from "../helpers/authed-app";
import { adminRequest, signInPlatformAdmin, type AdminCaller } from "../helpers/admin-session";
import { expectContractResponse } from "../helpers/contract-response";

/**
 * Integration / contract — `GET /api/v1/admin/audit-logs` (OP-151 I6, contract
 * §9.9, schema §20.2; ADR-1021).
 *
 * §9.9 is one line and one path: `?tenantId=&actorId=&action=&targetKind=&
 * targetId=&from=&to=&cursor=`, read-only. The value of the endpoint is entirely
 * in the *answer*, though, and an audit browser that answers the wrong rows is
 * worse than none — an operator who filters a tenant and gets a page missing the
 * row they needed concludes the event never happened. Three properties are
 * therefore pinned here:
 *
 *   - **every documented filter selects on its own field**, and a
 *     platform-level row (no `tenantId`) is not swept into a tenant's page;
 *   - **`from`/`to` are an inclusive window** on `at`, the documented sort key
 *     (`{tenantId:1, at:-1}` and friends in schema §20.2) — the shipped admin
 *     ledger reader treats them the same way (`$gte`/`$lte`);
 *   - **pagination is the shared §0.8 cursor**, and walking it neither skips nor
 *     repeats a row, nor loses the newest-first order.
 *
 * ## Contract expected of the implementation
 *
 * - `@/app/api/v1/admin/audit-logs/route` exports `GET` (`admin` label):
 *   `200 { data, page: { nextCursor, hasMore, limit } }`, newest-first on `at`
 *   with `_id` as the tiebreaker, each row carrying `id` (never `_id`),
 *   `action`, `actor { kind, id }`, `target { kind, id }`, `tenantId` (absent or
 *   `null` on a platform-level row), `before`, `after`, an optional `reason` and
 *   `at` as ISO-8601.
 * - An unparseable or foreign cursor is `400 invalid_cursor` (the shipped
 *   `parsePageQuery` behaviour every cursor page already has).
 *
 * ## Assumptions recorded in ADR-1021
 *
 * - **Newest first.** §9.9 does not state an order; both documented index shapes
 *   end in `at:-1`, and every other admin ledger read (dispatches, data
 *   requests) sorts newest-first on its own key, so the audit browser does too.
 * - **`from`/`to` are inclusive** (`$gte`/`$lte`), matching
 *   `buildDispatchFilter`'s window on `queuedAt` rather than inventing a
 *   half-open one for this endpoint alone.
 * - **The row's own TTL stamp is not pinned.** Whether the reader also serves
 *   `expireAt` is the GREEN's choice; only `_id` is forbidden here (§0.15).
 */

/** The tenant both tenant-scoped fixture rows belong to. */
const TENANT_A = "6a1b2c3d4e5f60718293a4b5";

/** A second tenant, so a `tenantId` filter has something to exclude. */
const TENANT_B = "6a1b2c3d4e5f60718293a4b6";

/** The admin who wrote the settings rows. */
const ADMIN_ID = "0b6c1d2e3f40516273849506";

/** A second admin, so an `actorId` filter has something to exclude. */
const OTHER_ADMIN_ID = "0b6c1d2e3f40516273849507";

/** One served audit row, as far as these cases read it. */
interface AuditRow {
  readonly id: string;
  readonly action: string;
  readonly actor: { readonly kind: string; readonly id: string };
  readonly target: { readonly kind: string; readonly id: string };
  readonly tenantId?: string | null;
  readonly reason?: string | null;
  readonly at: string;
}

/** The §0.8 page envelope. */
interface AuditPage {
  readonly data: readonly AuditRow[];
  readonly page: {
    readonly nextCursor: string | null;
    readonly hasMore: boolean;
    readonly limit: number;
  };
}

let app: TestApp;

beforeAll(async () => {
  app = await startTestApp({ prefix: "op151-audit-logs" });
}, 120_000);

afterAll(async () => {
  await app.cleanup();
});

beforeEach(async () => {
  await app.db.collection(COLLECTIONS.auditLogs).deleteMany({});
});

/** The five rows every filter case starts from, newest first as seeded. */
const FIXTURE_ROWS = [
  makeAuditLogDocument({
    at: new Date("2026-03-01T10:00:00.000Z"),
    action: "admin.settings.updated",
    actor: { kind: "admin", id: ADMIN_ID, ipHash: "a".repeat(64), uaHash: "b".repeat(64) },
    target: { kind: "pipeline", id: "settings" },
    tenantId: TENANT_A,
    reason: "Tighten the dunning grace window.",
  }),
  makeAuditLogDocument({
    at: new Date("2026-03-01T09:00:00.000Z"),
    action: "admin.settings.updated",
    actor: { kind: "admin", id: OTHER_ADMIN_ID, ipHash: "a".repeat(64), uaHash: "b".repeat(64) },
    target: { kind: "notification_type", id: "collab.invite.sent" },
    reason: "Disable a duplicated channel.",
  }),
  makeAuditLogDocument({
    at: new Date("2026-03-01T08:00:00.000Z"),
    action: "member.removed",
    actor: { kind: "admin", id: ADMIN_ID, ipHash: "a".repeat(64), uaHash: "b".repeat(64) },
    target: { kind: "user", id: "0b6c1d2e3f40516273849599" },
    tenantId: TENANT_A,
  }),
  makeAuditLogDocument({
    at: new Date("2026-03-01T07:00:00.000Z"),
    action: "admin.plan.modified",
    actor: { kind: "admin", id: OTHER_ADMIN_ID, ipHash: "a".repeat(64), uaHash: "b".repeat(64) },
    target: { kind: "plan", id: "starter" },
    tenantId: TENANT_B,
  }),
  makeAuditLogDocument({
    at: new Date("2026-03-01T06:00:00.000Z"),
    action: "subscription.downgraded",
    actor: { kind: "system", id: "dunning", ipHash: null, uaHash: null },
    target: { kind: "subscription", id: "6a1b2c3d4e5f60718293a4c1" },
  }),
];

/** Insert the fixture rows. */
async function seedAuditRows(): Promise<void> {
  await app.db
    .collection(COLLECTIONS.auditLogs)
    .insertMany(FIXTURE_ROWS.map((row) => ({ ...row })));
}

/** A `GET /api/v1/admin/audit-logs` request with an optional query string. */
function auditLogsGet(admin: AdminCaller | undefined, query = "", cookie?: string): Request {
  return adminRequest(`/api/v1/admin/audit-logs${query}`, {
    method: "GET",
    cookie: cookie ?? admin?.cookie,
  });
}

/** Parse one list answer, running the §0.12/§0.15 envelope checks. */
async function readPage(response: Response): Promise<AuditPage> {
  const body = (await response.clone().json()) as AuditPage;
  expectContractResponse(response, body);
  return body;
}

describe("I6: the audit browser answers the documented filters", () => {
  it("I6: answers every stored row newest-first with the §0.8 page envelope", async () => {
    const admin = await signInPlatformAdmin(app, "op151-audit-all");
    await seedAuditRows();

    const response = await listAuditLogs(auditLogsGet(admin));
    const body = await readPage(response);

    expect(response.status).toBe(200);
    expect(body.data.map((row) => row.at)).toEqual([
      "2026-03-01T10:00:00.000Z",
      "2026-03-01T09:00:00.000Z",
      "2026-03-01T08:00:00.000Z",
      "2026-03-01T07:00:00.000Z",
      "2026-03-01T06:00:00.000Z",
    ]);
    expect(body.page).toEqual({ nextCursor: null, hasMore: false, limit: 40 });
    expect(Object.keys(body.data.at(0) ?? {})).not.toContain("_id");
    expect(body.data.at(0)).toMatchObject({
      action: "admin.settings.updated",
      actor: { kind: "admin", id: ADMIN_ID },
      target: { kind: "pipeline", id: "settings" },
      tenantId: TENANT_A,
      reason: "Tighten the dunning grace window.",
    });
  });

  it("I6: filters on action", async () => {
    const admin = await signInPlatformAdmin(app, "op151-audit-action");
    await seedAuditRows();

    const body = await readPage(
      await listAuditLogs(auditLogsGet(admin, "?action=admin.settings.updated"))
    );

    expect(body.data.map((row) => row.at)).toEqual([
      "2026-03-01T10:00:00.000Z",
      "2026-03-01T09:00:00.000Z",
    ]);
  });

  it("I6: filters on targetKind and targetId together", async () => {
    const admin = await signInPlatformAdmin(app, "op151-audit-target");
    await seedAuditRows();

    const body = await readPage(
      await listAuditLogs(auditLogsGet(admin, "?targetKind=plan&targetId=starter"))
    );

    expect(body.data).toHaveLength(1);
    expect(body.data.at(0)).toMatchObject({
      action: "admin.plan.modified",
      target: { kind: "plan", id: "starter" },
    });
  });

  it("I6: filters on tenantId and leaves a platform-level row out", async () => {
    const admin = await signInPlatformAdmin(app, "op151-audit-tenant");
    await seedAuditRows();

    const body = await readPage(await listAuditLogs(auditLogsGet(admin, `?tenantId=${TENANT_A}`)));

    expect(body.data.map((row) => row.at)).toEqual([
      "2026-03-01T10:00:00.000Z",
      "2026-03-01T08:00:00.000Z",
    ]);
    expect(body.data.every((row) => row.tenantId === TENANT_A)).toBe(true);
  });

  it("I6: filters on actorId", async () => {
    const admin = await signInPlatformAdmin(app, "op151-audit-actor");
    await seedAuditRows();

    const body = await readPage(
      await listAuditLogs(auditLogsGet(admin, `?actorId=${OTHER_ADMIN_ID}`))
    );

    expect(body.data.map((row) => row.at)).toEqual([
      "2026-03-01T09:00:00.000Z",
      "2026-03-01T07:00:00.000Z",
    ]);
  });

  it("I6: applies from and to as an inclusive window on at", async () => {
    const admin = await signInPlatformAdmin(app, "op151-audit-window");
    await seedAuditRows();

    const body = await readPage(
      await listAuditLogs(
        auditLogsGet(admin, "?from=2026-03-01T08%3A00%3A00.000Z&to=2026-03-01T09%3A00%3A00.000Z")
      )
    );

    expect(body.data.map((row) => row.at)).toEqual([
      "2026-03-01T09:00:00.000Z",
      "2026-03-01T08:00:00.000Z",
    ]);
  });

  it("I6: walks the cursor across three pages without skipping or repeating a row", async () => {
    const admin = await signInPlatformAdmin(app, "op151-audit-pages");
    await seedAuditRows();

    const first = await readPage(await listAuditLogs(auditLogsGet(admin, "?limit=2")));
    expect(first.data).toHaveLength(2);
    expect(first.page.hasMore).toBe(true);
    const firstCursor = first.page.nextCursor;
    expect(typeof firstCursor).toBe("string");
    if (firstCursor === null) {
      throw new Error("a page with hasMore=true must carry a nextCursor");
    }

    const second = await readPage(
      await listAuditLogs(auditLogsGet(admin, `?limit=2&cursor=${encodeURIComponent(firstCursor)}`))
    );
    expect(second.data).toHaveLength(2);
    expect(second.page.hasMore).toBe(true);
    const secondCursor = second.page.nextCursor;
    if (secondCursor === null) {
      throw new Error("a page with hasMore=true must carry a nextCursor");
    }

    const third = await readPage(
      await listAuditLogs(
        auditLogsGet(admin, `?limit=2&cursor=${encodeURIComponent(secondCursor)}`)
      )
    );
    expect(third.data).toHaveLength(1);
    expect(third.page).toMatchObject({ hasMore: false, nextCursor: null });

    const walked = [...first.data, ...second.data, ...third.data];
    expect(walked.map((row) => row.at)).toEqual(FIXTURE_ROWS.map((row) => row.at.toISOString()));
    expect(new Set(walked.map((row) => row.id)).size).toBe(FIXTURE_ROWS.length);
  });

  it("I6: refuses an unparseable cursor with 400 invalid_cursor", async () => {
    const admin = await signInPlatformAdmin(app, "op151-audit-bad-cursor");
    await seedAuditRows();

    const response = await listAuditLogs(auditLogsGet(admin, "?cursor=not-a-cursor"));

    expect(response.status).toBe(400);
    const body: unknown = await response.clone().json();
    expectContractResponse(response, body);
    expect(body).toMatchObject({ error: { code: "invalid_cursor" } });
  });
});

describe("the audit browser is admin-labelled (§9.1)", () => {
  it("answers 401 authentication_required without a session", async () => {
    const response = await listAuditLogs(auditLogsGet(undefined));

    expect(response.status).toBe(401);
    const body: unknown = await response.clone().json();
    expectContractResponse(response, body);
    expect(body).toMatchObject({ error: { code: "authentication_required" } });
  });

  it("answers 403 forbidden for a signed-in user who is not a platform admin", async () => {
    const client: SignedInUser = await app.signIn(makeIdentity("op151-audit-client"));

    const response = await listAuditLogs(auditLogsGet(undefined, "", client.cookie));

    expect(response.status).toBe(403);
    const body: unknown = await response.clone().json();
    expectContractResponse(response, body);
    expect(body).toMatchObject({ error: { code: "forbidden" } });
  });
});
