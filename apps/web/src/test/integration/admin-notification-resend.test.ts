import { ObjectId } from "mongodb";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The failing-send seam (ADR-1025 §D1).
 *
 * The route reads its transport from `@/server/services/notification-transport`
 * — the documented "routes depend on services, never on `@/server/adapters/**`"
 * accessor — so that module is the only seam this file mocks. The double
 * **delegates** to the real transport unless a case arms it with a
 * `TransportError`: the twelve shipped arms below must keep sending through the
 * memory outbox, and only the rejected-send arms replace the answer.
 */
const transportFailure = vi.hoisted((): { error: Error | null } => ({ error: null }));

vi.mock("@/server/services/notification-transport", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/services/notification-transport")>();
  return {
    ...actual,
    getNotificationTransport: () => {
      const transport = actual.getNotificationTransport();
      return {
        ...transport,
        send: (message: OutboundMessage) =>
          transportFailure.error === null
            ? transport.send(message)
            : Promise.reject(transportFailure.error),
      };
    },
  };
});

/**
 * The audit seam — the reverse arm of the "same transaction" claim (§9.1,
 * ADR-1025 §D1).
 *
 * `defineAdminMutation` writes the `auditLogs` row inside the mutation's own
 * transaction, so a failing sink must roll the mutation's own write back with
 * it. The double **delegates** to the real writer unless a case arms it with an
 * `Error`; `adminAuditActor` and every other export stay real.
 */
const auditFailure = vi.hoisted((): { error: Error | null } => ({ error: null }));

vi.mock("@/server/audit/audit-log", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/audit/audit-log")>();
  return {
    ...actual,
    writeAuditLog: (
      session: Parameters<typeof actual.writeAuditLog>[0],
      entry: Parameters<typeof actual.writeAuditLog>[1]
    ) =>
      auditFailure.error === null
        ? actual.writeAuditLog(session, entry)
        : Promise.reject(auditFailure.error),
  };
});

import { POST as resendDispatch } from "@/app/api/v1/admin/notifications:resend/route";
import { TransportError } from "@/server/adapters/transport-error";
import { COLLECTIONS } from "@/server/db/collections";
import { createLogger, getLogger, memoryTransport, setLogger, type Logger } from "@/server/logging";
import { contactHashOf } from "@/server/notifications/contact-hash";
import type { OutboundMessage } from "@/server/notifications/message-transport";
import { SEED_NOTIFICATION_TYPES } from "@/server/notifications/notification-types.values";

import { makeIdentity, startTestApp, type SignedInUser, type TestApp } from "../helpers/authed-app";
import { adminRequest, signInPlatformAdmin, type AdminCaller } from "../helpers/admin-session";
import { expectContractResponse } from "../helpers/contract-response";
import { makeDispatchRow } from "../factories/dispatch-row";

/**
 * I3–I5 — the admin resend (OP-147 §5, contract §9.5).
 *
 * §9.5: *"`{ dispatchId, reason }` → re-renders and re-dispatches. Creates a
 * **new** dispatch row (the ledger is append-only) linked via
 * `originalDispatchId`. Rate-limited 20 / hour / admin."* Three properties carry
 * the risk, and each gets its own cases:
 *
 *   - **The ledger is append-only.** The original row is a historical fact
 *     (schema §19.5). A resend must not touch it — not its `status`, not its
 *     `attempts`, not its `sentAt`. The new row names it with
 *     `originalDispatchId` and carries **no** `dedupeKey`, because the ledger's
 *     unique index is `{tenantId, dedupeKey}` and copying the original's key
 *     would refuse the insert.
 *   - **A credential is never resendable.** An OTP dispatch is `retainBody:
 *     false` and its code has expired by the time support looks (rule 6), so an
 *     OTP resend is `422`.
 *   - **One admin's 21st resend in an hour is `429`** and writes nothing; the
 *     cap is per admin, so a second operator is not affected by the first's
 *     burst.
 *
 * ## Contract expected of the implementation
 *
 * `@/app/api/v1/admin/notifications:resend/route` exports `POST` for
 * `{ dispatchId: <24-hex>, reason: 1–500 chars }`, declared through
 * `defineAdminMutation` (§9.1: `admin` label, reason required, one audit row in
 * the mutation's transaction), answering
 *
 * ```json
 * { "dispatchId": "<new 24-hex>", "originalDispatchId": "<original 24-hex>",
 *   "typeKey": "account.welcome", "channel": "email", "status": "sent" }
 * ```
 *
 * and inserting one `notificationDispatches` row: the original's scope
 * (`userId`, `tenantId`, `eventId`, `typeKey`, `channelGroup`, `channel`), the
 * **current** template's rendered copy and `templateVersion`, the same
 * `contactHash`, `status: "sent"`, `sentAt`, the memory outbox's `providerRef`,
 * `dedupeKey: null` and `originalDispatchId`.
 *
 * The same call writes exactly one `auditLogs` row (§9.1): action
 * `admin.notification.resend`, target `{ kind: "notification_dispatch", id:
 * <new id> }`, the operator's `reason`, an empty `before` (a resend changes no
 * existing row) and an `after` naming the ledger facts — never the rendered
 * copy, the digest or the address (§0.15, ADR-1011 §D8).
 *
 * ## Assumptions recorded in ADR-1011
 *
 * The happy path is pinned against a **variable-free** template. The shipped
 * copy interpolates `{{actionUrl}}`, which a dispatch row does not store, so
 * re-rendering link-bearing copy needs a payload source this lane does not have;
 * interpolating it is an open question, not a behaviour pinned here. The OTP
 * refusal reuses `422 validation_failed` because Appendix A.8 carries no
 * resend-specific code and this lane must not widen the contract surface.
 */

/** The resend response, as these cases read it. */
interface ResendBody {
  readonly dispatchId: string;
  readonly originalDispatchId: string;
  readonly typeKey: string;
  readonly channel: string;
  readonly status: string;
}

/** The §0.6 failure envelope, as these cases read it. */
interface ErrorBody {
  readonly error: { readonly code: string; readonly details?: Record<string, unknown> };
}

/** One `auditLogs` row, as the §9.1 cases read it. */
interface AuditRow {
  readonly actor?: { readonly kind?: string; readonly id?: string };
  readonly action?: string;
  readonly target?: { readonly kind?: string; readonly id?: string };
  readonly before?: unknown;
  readonly after?: unknown;
  readonly reason?: unknown;
}

/** The non-OTP type the happy path resends; its seeded copy has no variables. */
const RESENDABLE_TYPE = "account.welcome";

/** The shipped OTP type whose dispatch must never be resendable. */
const OTP_TYPE = "auth.otp.email.requested";

/** The current template version the resend must pick up (the original holds 1). */
const CURRENT_TEMPLATE_VERSION = 7;

/**
 * The instant both 20/hour cases run at.
 *
 * `Date` is frozen there, so all 21 calls of a burst fall inside one fixed
 * window. A real clock can cross the window boundary between the 20th and the
 * 21st call, which would turn a correct per-admin limiter red and a broken one
 * green; the anchored instant is what makes the cap a deterministic fact
 * (ADR-1011 §D7).
 */
const BURST_INSTANT = new Date("2027-03-01T00:00:00.000Z");

let app: TestApp;
let admin: AdminCaller;
let recipient: SignedInUser;

/**
 * The process logger a log-asserting case replaced with its sink, held here so
 * `afterEach` can put it back even when the case fails mid-assertion.
 */
let previousLogger: Logger | null = null;

beforeAll(async () => {
  app = await startTestApp({ prefix: "op147-resend" });
  admin = await signInPlatformAdmin(app, "op147-resend-admin");
  recipient = await app.signIn(makeIdentity("op147-resend-recipient"));
}, 120_000);

afterAll(async () => {
  await app.cleanup();
});

// A case that freezes `Date` (the two 20/hour bursts) restores the real clock
// even when it fails, so a later case never runs at an anchored instant. The
// transport double is disarmed for the same reason: no case inherits another's
// rejected send. The process logger a log-asserting case installed is put back
// the same way, so no later arm writes into a sink that case owns.
afterEach(() => {
  vi.useRealTimers();
  transportFailure.error = null;
  auditFailure.error = null;
  if (previousLogger !== null) {
    setLogger(previousLogger);
    previousLogger = null;
  }
});

beforeEach(async () => {
  await Promise.all(
    [
      COLLECTIONS.dispatches,
      COLLECTIONS.notificationTemplates,
      COLLECTIONS.notificationTypes,
      COLLECTIONS.auditLogs,
    ].map((name) => app.db.collection(name).deleteMany({}))
  );

  await app.db
    .collection(COLLECTIONS.notificationTypes)
    .insertMany(SEED_NOTIFICATION_TYPES.map((type) => ({ ...type })));

  // The copy the resend must render: unconditional, so the re-render is a pure
  // function of the stored template, and versioned above the original row's 1.
  await app.db.collection(COLLECTIONS.notificationTemplates).insertMany([
    {
      _id: new ObjectId(),
      typeKey: RESENDABLE_TYPE,
      channel: "email",
      locale: "en-IN",
      subjectTemplate: "Welcome to OpenPic",
      bodyTemplate: "Your account is ready.",
      variables: [],
      providerRefs: { whatsappTemplateName: null },
      version: CURRENT_TEMPLATE_VERSION,
      active: true,
    },
    {
      _id: new ObjectId(),
      typeKey: OTP_TYPE,
      channel: "email",
      locale: "en-IN",
      subjectTemplate: "Your OpenPic verification code",
      bodyTemplate: "Your OpenPic verification code is {{code}}. It expires in a few minutes.",
      variables: ["code"],
      providerRefs: { whatsappTemplateName: null },
      version: 1,
      active: true,
    },
  ]);
});

/**
 * Insert one dispatch row and answer its id.
 *
 * @param overrides - The fields the case is about.
 * @returns The inserted row's `_id`.
 */
async function seedDispatch(
  overrides: Parameters<typeof makeDispatchRow>[0] = {}
): Promise<ObjectId> {
  const row = makeDispatchRow(overrides);
  const result = await app.db.collection(COLLECTIONS.dispatches).insertOne(row);
  return result.insertedId;
}

/** The digest of the recipient's address, which the resend must copy untouched. */
function recipientDigest(): string {
  return contactHashOf(recipient.identity.email);
}

/**
 * A deliverable original row: a `sent` email dispatch of the resendable type.
 *
 * @param overrides - The fields the case is about.
 * @returns The inserted row's `_id`.
 */
async function seedDeliverable(overrides: Parameters<typeof makeDispatchRow>[0] = {}) {
  return seedDispatch({
    userId: recipient.userId,
    typeKey: RESENDABLE_TYPE,
    channelGroup: "email",
    channel: "email",
    status: "sent",
    contactHash: recipientDigest(),
    templateVersion: 1,
    dedupeKey: `${RESENDABLE_TYPE}:${recipient.userId.toHexString()}:email`,
    sentAt: new Date("2026-11-30T09:00:00.000Z"),
    ...overrides,
  });
}

/**
 * Post a resend as the suite's admin.
 *
 * @param body - The JSON body to send.
 * @param cookie - The caller's session cookie.
 * @returns The response.
 */
function resend(body: unknown, cookie: string = admin.cookie): Promise<Response> {
  return resendDispatch(
    adminRequest("/api/v1/admin/notifications:resend", { method: "POST", cookie, body })
  );
}

/**
 * Read one dispatch row.
 *
 * @param id - The row's id.
 * @returns The stored document, or `null`.
 */
async function storedDispatch(id: ObjectId): Promise<Record<string, unknown> | null> {
  return app.db.collection(COLLECTIONS.dispatches).findOne({ _id: id });
}

/**
 * Every `auditLogs` row the run wrote.
 *
 * @returns The stored rows in insertion order.
 */
async function auditRows(): Promise<AuditRow[]> {
  return (await app.db.collection(COLLECTIONS.auditLogs).find({}).toArray()) as AuditRow[];
}

/**
 * Drop the ledger rows the arrange's own sign-in wrote.
 *
 * The harness sign-in is the real email-OTP handshake, and its verification
 * send is itself a dispatch (`auth.otp.email.requested`). A case that signs a
 * caller in *inside* the case would otherwise measure that arrange row instead
 * of the row it seeded — the same fix OP-146 applied to the template arms.
 */
async function clearDispatches(): Promise<void> {
  await app.db.collection(COLLECTIONS.dispatches).deleteMany({});
}

describe("POST /admin/notifications:resend — a new ledger row (§9.5)", () => {
  it("I3: re-renders from the current template into a new row linked by originalDispatchId", async () => {
    const tenantId = new ObjectId();
    const eventId = new ObjectId();
    const original = await seedDeliverable({ tenantId, eventId });

    const response = await resend({
      dispatchId: original.toHexString(),
      reason: "customer did not receive it",
    });
    const body = (await response.json()) as ResendBody;

    expect(response.status).toBe(200);
    expectContractResponse(response, body);
    expect(body).toEqual({
      dispatchId: expect.any(String),
      originalDispatchId: original.toHexString(),
      typeKey: RESENDABLE_TYPE,
      channel: "email",
      status: "sent",
    });
    expect(JSON.stringify(body)).not.toContain(recipient.identity.email);

    const created = await storedDispatch(new ObjectId(body.dispatchId));
    expect(created).toMatchObject({
      originalDispatchId: original,
      userId: recipient.userId,
      tenantId,
      eventId,
      typeKey: RESENDABLE_TYPE,
      channelGroup: "email",
      channel: "email",
      status: "sent",
      contactHash: recipientDigest(),
      templateVersion: CURRENT_TEMPLATE_VERSION,
      subject: "Welcome to OpenPic",
      body: "Your account is ready.",
      dedupeKey: null,
      attempts: 1,
      skipReason: null,
      lastError: null,
    });
    expect(created?.sentAt).toBeInstanceOf(Date);
    expect(created?.providerRef).toMatchObject({ messageId: expect.stringMatching(/^memory-/) });
  });

  it("I3: leaves the original row byte-for-byte unchanged (the ledger is append-only)", async () => {
    const original = await seedDeliverable();
    const before = await storedDispatch(original);

    const response = await resend({
      dispatchId: original.toHexString(),
      reason: "customer did not receive it",
    });
    expect(response.status).toBe(200);

    const after = await storedDispatch(original);
    expect(after).toEqual(before);
    expect(after).not.toHaveProperty("originalDispatchId");
  });

  it("I3: writes exactly one new row per resend", async () => {
    const original = await seedDeliverable();

    const response = await resend({
      dispatchId: original.toHexString(),
      reason: "customer did not receive it",
    });
    expect(response.status).toBe(200);

    expect(await app.db.collection(COLLECTIONS.dispatches).countDocuments({})).toBe(2);
  });

  it("I3: writes one §9.1 audit row naming the new dispatch, never the copy", async () => {
    const original = await seedDeliverable();
    const reason = "customer did not receive it";

    const response = await resend({ dispatchId: original.toHexString(), reason });
    const body = (await response.json()) as ResendBody;
    expect(response.status).toBe(200);

    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    const audit = rows[0];

    // The audit row names the privileged act, the durable fact this mutation
    // created (the new dispatch), and the operator who did it (§20.2, §9.1).
    // `notification_dispatch` is a member of the closed `AdminMutationTarget`
    // union (ADR-1011 §D8).
    expect(audit).toMatchObject({
      action: "admin.notification.resend",
      target: { kind: "notification_dispatch", id: body.dispatchId },
      actor: { kind: "admin", id: admin.userId.toHexString() },
      reason,
    });
    // A resend changes nothing that existed before, so `before` is empty; the
    // `after` snapshot carries the ledger facts, not the rendered copy.
    expect(audit?.before).toEqual({});
    expect(audit?.after).toMatchObject({
      typeKey: RESENDABLE_TYPE,
      channel: "email",
      status: "sent",
    });
    expect(String((audit?.after as { originalDispatchId?: unknown }).originalDispatchId)).toBe(
      original.toHexString()
    );
    // §0.15: neither the rendered copy, nor the recipient's digest, nor the
    // address reaches the audit log.
    const stored = JSON.stringify(audit);
    expect(stored).not.toContain("Welcome to OpenPic");
    expect(stored).not.toContain("Your account is ready.");
    expect(stored).not.toContain(recipientDigest());
    expect(stored).not.toContain(recipient.identity.email);
    expect(audit?.actor).not.toHaveProperty("ip");
  });

  it("I3: answers 404 for a dispatch id that names no row", async () => {
    const response = await resend({
      dispatchId: new ObjectId().toHexString(),
      reason: "customer did not receive it",
    });
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(404);
    expectContractResponse(response, body);
    expect(body.error.code).toBe("not_found");
    expect(await app.db.collection(COLLECTIONS.dispatches).countDocuments({})).toBe(0);
  });

  it("I3: requires a reason", async () => {
    const original = await seedDeliverable();

    const response = await resend({ dispatchId: original.toHexString() });
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(422);
    expectContractResponse(response, body);
    expect(body.error.code).toBe("reason_required");
    expect(await app.db.collection(COLLECTIONS.dispatches).countDocuments({})).toBe(1);
  });

  it("I4: refuses to resend an OTP dispatch with 422 and writes nothing", async () => {
    const original = await seedDispatch({
      userId: recipient.userId,
      typeKey: OTP_TYPE,
      channelGroup: "email",
      channel: "email",
      status: "sent",
      contactHash: recipientDigest(),
    });

    const response = await resend({
      dispatchId: original.toHexString(),
      reason: "customer says the code never arrived",
    });
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(422);
    expectContractResponse(response, body);
    expect(body.error.code).toBe("validation_failed");
    expect(await app.db.collection(COLLECTIONS.dispatches).countDocuments({})).toBe(1);
  });

  it("I5: answers 429 on the 21st resend within the hour and writes nothing more", async () => {
    // One anchored window for the whole burst (ADR-1011 §D7): the 20 allowed
    // calls and the 21st denial all read the same instant, so the cap is
    // measured as a fact rather than against a window that may roll over.
    // The clock is frozen *before* the sign-in because the session is minted
    // with the 7-day TTL from the same `Date`: a session created on the real
    // clock would already be expired at the anchored instant.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(BURST_INSTANT);

    const burstAdmin = await signInPlatformAdmin(app, "op147-resend-burst");
    const original = await seedDeliverable();
    // The arrange's own rows (the sign-in's OTP dispatch, the seeded original)
    // are the baseline the burst must add exactly 20 rows to.
    const rowsBeforeBurst = await app.db.collection(COLLECTIONS.dispatches).countDocuments({});

    for (let attempt = 1; attempt <= 20; attempt += 1) {
      const allowed = await resend(
        { dispatchId: original.toHexString(), reason: `retry ${String(attempt)}` },
        burstAdmin.cookie
      );
      expect(allowed.status, `resend ${String(attempt)} of the allowed 20`).toBe(200);
    }

    const beforeDenial = await app.db.collection(COLLECTIONS.dispatches).countDocuments({});

    const denied = await resend(
      { dispatchId: original.toHexString(), reason: "retry 21" },
      burstAdmin.cookie
    );
    const body = (await denied.json()) as ErrorBody;

    expect(denied.status).toBe(429);
    expectContractResponse(denied, body);
    expect(body.error.code).toBe("rate_limited");
    expect(denied.headers.get("retry-after")).not.toBeNull();
    expect(await app.db.collection(COLLECTIONS.dispatches).countDocuments({})).toBe(beforeDenial);
    expect(beforeDenial).toBe(rowsBeforeBurst + 20);
  });

  it("I5: keeps the cap per admin, so a second operator can still resend", async () => {
    // Same anchored window as the 21st-resend case (ADR-1011 §D7), frozen
    // before either session is minted so both are live at the anchored instant.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(BURST_INSTANT);

    const burstAdmin = await signInPlatformAdmin(app, "op147-resend-burst-owner");
    const secondAdmin = await signInPlatformAdmin(app, "op147-resend-burst-other");
    const original = await seedDeliverable();

    for (let attempt = 1; attempt <= 20; attempt += 1) {
      const allowed = await resend(
        { dispatchId: original.toHexString(), reason: `retry ${String(attempt)}` },
        burstAdmin.cookie
      );
      expect(allowed.status, `resend ${String(attempt)} of the allowed 20`).toBe(200);
    }

    const other = await resend(
      { dispatchId: original.toHexString(), reason: "second operator resend" },
      secondAdmin.cookie
    );

    expect(other.status).toBe(200);
  });
});

describe("the admin label on the resend (§9.1)", () => {
  it("refuses an unauthenticated resend with 401", async () => {
    const original = await seedDeliverable();

    const response = await resend(
      { dispatchId: original.toHexString(), reason: "customer did not receive it" },
      ""
    );

    expect(response.status).toBe(401);
    expect(await app.db.collection(COLLECTIONS.dispatches).countDocuments({})).toBe(1);
  });

  it("refuses a signed-in non-admin's resend with 403", async () => {
    const member = await app.signIn(makeIdentity("op147-resend-member"));
    await clearDispatches();
    const original = await seedDeliverable();

    const response = await resend(
      { dispatchId: original.toHexString(), reason: "customer did not receive it" },
      member.cookie
    );
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(403);
    expect(body.error.code).toBe("forbidden");
    expect(await app.db.collection(COLLECTIONS.dispatches).countDocuments({})).toBe(1);
  });

  it("refuses a platform admin whose account never enrolled a second factor with 403 admin_2fa_required", async () => {
    const noSecondFactor = await signInPlatformAdmin(app, "op147-resend-no-2fa", {
      twoFactor: false,
    });
    await clearDispatches();
    const original = await seedDeliverable();

    const response = await resend(
      { dispatchId: original.toHexString(), reason: "customer did not receive it" },
      noSecondFactor.cookie
    );
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(403);
    expect(body.error.code).toBe("admin_2fa_required");
    expect(await app.db.collection(COLLECTIONS.dispatches).countDocuments({})).toBe(1);
    expect(await app.db.collection(COLLECTIONS.auditLogs).countDocuments({})).toBe(0);
  });
});

/**
 * The rejected-send pack (ADR-1025 §D1, findings F1/F4 of
 * the OP-147 landing review).
 *
 * A resend's transport call can reject — a provider timeout, an HTTP refusal —
 * and today that rejection aborts `defineAdminMutation`'s transaction, so the
 * ledger records nothing about the attempt and the operator sees a `500`. The
 * decision is that the **attempt is a ledger fact**: the mutation catches the
 * rejection, inserts one `status: "failed"` row inside the same transaction
 * (so the row and the §9.1 audit row commit or abort together, and there is no
 * write outside the transaction), and answers `200` with the ledger facts.
 *
 * `lastError` is the shipped `classifyRedeliveryError(error)` — the same
 * classifier the redelivery path uses — and it stays **off** the wire: the
 * operator reads it from `GET /admin/notification-dispatches` (the row already
 * serves `lastError`). A retryable row is what the `notification-dispatch-retry`
 * cron sweeps; that sweep is not pinned here.
 */
describe("POST /admin/notifications:resend — a rejected transport send (§9.5, ADR-1025 §D1)", () => {
  /**
   * The instant every rejected-send case runs at.
   *
   * `Date` is frozen there **before** the caller signs in, because the session
   * is minted with the 7-day TTL from the same `Date` (the D7a pattern the
   * 20/hour arms above use). The row's `queuedAt`/`failedAt` and its
   * `expireAt = queuedAt + 180 days` are then exact rather than approximately
   * now.
   */
  const FAILED_SEND_INSTANT = new Date("2027-02-01T00:00:00.000Z");

  /** §19.5's dispatch retention: 180 days. */
  const RETENTION_MS = 180 * 24 * 60 * 60 * 1000;

  /**
   * Freeze the clock at {@link FAILED_SEND_INSTANT} and sign in a fresh admin.
   *
   * A fresh caller per case keeps the 20/hour cap out of the way: the limiter
   * is keyed per admin, and a shared caller would spend its window across the
   * arms.
   *
   * @param handle - The identity suffix the harness builds the admin from.
   * @returns The signed-in caller.
   */
  async function frozenAdmin(handle: string): Promise<AdminCaller> {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(FAILED_SEND_INSTANT);
    const caller = await signInPlatformAdmin(app, handle);
    // The sign-in is the real email-OTP handshake and its send is itself a
    // dispatch row (`auth.otp.email.requested`); drop it so a count measures the
    // resend, not the arrange.
    await clearDispatches();
    return caller;
  }

  it("I6: answers 200 and stores one failed row when a retryable send rejects", async () => {
    const failingAdmin = await frozenAdmin("op147-resend-failed-retryable");
    const tenantId = new ObjectId();
    const eventId = new ObjectId();
    const original = await seedDeliverable({ tenantId, eventId });
    const preImage = await storedDispatch(original);
    transportFailure.error = new TransportError("Transport request timed out.", {
      retryable: true,
      code: "timeout",
    });

    const response = await resend(
      { dispatchId: original.toHexString(), reason: "customer did not receive it" },
      failingAdmin.cookie
    );
    const body = (await response.json()) as ResendBody;

    expect(response.status).toBe(200);
    expectContractResponse(response, body);
    // The wire carries ledger facts only. `toEqual` is exact: a `lastError`
    // field on the body would fail this, which is the point — the operator
    // reads the classification from the ledger read (§9.5), not from here.
    expect(body).toEqual({
      dispatchId: expect.any(String),
      originalDispatchId: original.toHexString(),
      typeKey: RESENDABLE_TYPE,
      channel: "email",
      status: "failed",
    });
    expect(body.dispatchId).not.toBe(original.toHexString());
    expect(JSON.stringify(body)).not.toContain("timeout");

    const created = await storedDispatch(new ObjectId(body.dispatchId));
    expect(created).toMatchObject({
      userId: recipient.userId,
      tenantId,
      eventId,
      typeKey: RESENDABLE_TYPE,
      channelGroup: "email",
      channel: "email",
      status: "failed",
      skipReason: null,
      until: null,
      subject: "Welcome to OpenPic",
      body: "Your account is ready.",
      contactHash: recipientDigest(),
      templateVersion: CURRENT_TEMPLATE_VERSION,
      dedupeKey: null,
      providerRef: null,
      attempts: 1,
      queuedAt: FAILED_SEND_INSTANT,
      sentAt: null,
      deliveredAt: null,
      failedAt: FAILED_SEND_INSTANT,
      notificationId: null,
      expireAt: new Date(FAILED_SEND_INSTANT.getTime() + RETENTION_MS),
      originalDispatchId: original,
    });
    // `classifyRedeliveryError`'s shape, exactly: no `status` key when the
    // error carries none, and no second classifier with a different vocabulary.
    expect(created?.lastError).toEqual({ retryable: true, code: "timeout" });

    // The original row is the historical fact the resend re-read; the failed
    // attempt must not edit it.
    expect(await storedDispatch(original)).toEqual(preImage);

    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: "admin.notification.resend",
      target: { kind: "notification_dispatch", id: body.dispatchId },
      actor: { kind: "admin", id: failingAdmin.userId.toHexString() },
      reason: "customer did not receive it",
    });
    expect(rows[0]?.before).toEqual({});
    expect(rows[0]?.after).toMatchObject({
      typeKey: RESENDABLE_TYPE,
      channel: "email",
      status: "failed",
    });
    expect(String((rows[0]?.after as { originalDispatchId?: unknown }).originalDispatchId)).toBe(
      original.toHexString()
    );
    const stored = JSON.stringify(rows[0]);
    expect(stored).not.toContain("Welcome to OpenPic");
    expect(stored).not.toContain("Your account is ready.");
    expect(stored).not.toContain(recipientDigest());
    expect(stored).not.toContain(recipient.identity.email);

    // One original + one failed attempt, and nothing else — a failed resend
    // writes no second row anywhere.
    expect(await app.db.collection(COLLECTIONS.dispatches).countDocuments({})).toBe(2);
  });

  it("I6: keeps a non-retryable classification on the failed row", async () => {
    const failingAdmin = await frozenAdmin("op147-resend-failed-terminal");
    const original = await seedDeliverable();
    transportFailure.error = new TransportError("Transport request failed with status 422.", {
      retryable: false,
      code: "http",
      status: 422,
    });

    const response = await resend(
      { dispatchId: original.toHexString(), reason: "customer did not receive it" },
      failingAdmin.cookie
    );
    const body = (await response.json()) as ResendBody;

    expect(response.status).toBe(200);
    expectContractResponse(response, body);
    expect(body.status).toBe("failed");

    const created = await storedDispatch(new ObjectId(body.dispatchId));
    expect(created?.status).toBe("failed");
    // A permanent refusal stays a permanent refusal: the row the retry cron
    // skips is the row the classifier described, `status` included.
    expect(created?.lastError).toEqual({ retryable: false, code: "http", status: 422 });
  });

  /**
   * The log half of the failed-attempt contract (finding F-5 of the OP-147
   * landing review).
   *
   * A rejected send now answers `200` and writes its `failed` row, so the
   * rejection no longer reaches `errorResponse` — and the error-level line that
   * used to record it (`apps/web/src/server/http/respond.ts`,
   * `event: "http.error"`) is gone with it. Without a line here a provider
   * outage on this endpoint is invisible to error-level alerting and only the
   * ledger row knows. The shipped fan-out writes the same ledger fact to the log
   * (`apps/web/src/server/notifications/fan-out.ts`, `getLogger().error(
   * "notification.dispatch_failed", { event, typeKey, channel, code,
   * contactHashPrefix })`), and §5.1 keeps an upstream contract break at
   * `error`; this route follows that convention.
   *
   * The sink is installed on the **process** logger via `setLogger`, which is
   * what `getLogger()` *and* a `requestLogger(...)` child both derive from, so
   * the case does not care which of the two the route uses. It runs at `trace`:
   * a line emitted at the wrong level then reds as a level mismatch instead of
   * leaving the sink silently empty.
   */
  it("F5: logs one notification.dispatch_failed line for a rejected send and none for a delivered one", async () => {
    const loggingAdmin = await frozenAdmin("op147-resend-log-line");
    const original = await seedDeliverable();
    const sink = memoryTransport();
    previousLogger = getLogger();
    setLogger(createLogger({ level: "trace", transports: [sink] }));
    transportFailure.error = new TransportError("Transport request timed out.", {
      retryable: true,
      code: "timeout",
    });

    const rejected = await resend(
      { dispatchId: original.toHexString(), reason: "customer did not receive it" },
      loggingAdmin.cookie
    );
    const rejectedBody = (await rejected.json()) as ResendBody;

    expect(rejected.status).toBe(200);
    expect(rejectedBody.status).toBe("failed");
    // The attempted row is still the ledger's record of the rejection; the log
    // line is the alerting channel beside it, never a replacement.
    expect((await storedDispatch(new ObjectId(rejectedBody.dispatchId)))?.status).toBe("failed");

    // Exactly one, and named: two lines for one attempt would page twice.
    const failureLines = sink.entries.filter(
      (entry) => entry.event === "notification.dispatch_failed"
    );
    expect(failureLines.map((entry) => entry.event)).toEqual(["notification.dispatch_failed"]);
    expect(failureLines).toHaveLength(1);
    // The sink runs at `trace`, so a line emitted at the wrong level is a level
    // mismatch here rather than an empty sink above.
    expect(failureLines.map((entry) => entry.level)).toEqual(["error"]);

    expect(failureLines[0]).toMatchObject({
      event: "notification.dispatch_failed",
      typeKey: RESENDABLE_TYPE,
      channel: "email",
      code: "timeout",
      // Six characters, the rule §9.5 publishes for `contactHashPrefix`: enough
      // to correlate, not enough to harvest the address.
      contactHashPrefix: recipientDigest().slice(0, 6),
    });

    // A correlation handle, not a copy of the message: no address, no rendered
    // copy, no full digest, no provider text (§0.15, ADR-1011 §D8).
    const written = JSON.stringify(failureLines);
    expect(written).not.toContain(recipient.identity.email);
    expect(written).not.toContain("Welcome to OpenPic");
    expect(written).not.toContain("Your account is ready.");
    expect(written).not.toContain(recipientDigest());
    expect(written).not.toContain("Transport request timed out.");

    // The control half: the same sink, a send that succeeds. The half above
    // proved the sink is connected, so an empty result here cannot be vacuous.
    sink.clear();
    transportFailure.error = null;

    const delivered = await resend(
      { dispatchId: original.toHexString(), reason: "customer did not receive it" },
      loggingAdmin.cookie
    );
    const deliveredBody = (await delivered.json()) as ResendBody;

    expect(delivered.status).toBe(200);
    expect(deliveredBody.status).toBe("sent");
    expect(sink.entries.filter((entry) => entry.event === "notification.dispatch_failed")).toEqual(
      []
    );
  });

  it("I6: answers 200 and stores a terminal render_error for a non-TransportError rejection", async () => {
    const failingAdmin = await frozenAdmin("op147-resend-failed-non-transport");
    const original = await seedDeliverable();
    // A bare `Error` is what a transport misconfiguration (`getNotificationTransport()`
    // itself throwing) and a non-transport rejection both surface as. ADR-1025
    // §D1 keeps them out of the retry cron by classifying them as a terminal
    // render error — the behaviour is intended, and until this arm nothing
    // pinned it.
    transportFailure.error = new Error("transport unavailable");

    const response = await resend(
      { dispatchId: original.toHexString(), reason: "customer did not receive it" },
      failingAdmin.cookie
    );
    const body = (await response.json()) as ResendBody;

    // The rejection is a ledger fact, not a server error: the caller reads 200.
    expect(response.status).toBe(200);
    expectContractResponse(response, body);
    expect(body.status).toBe("failed");

    const created = await storedDispatch(new ObjectId(body.dispatchId));
    expect(created?.status).toBe("failed");
    // Exactly the classifier's fallback: `retryable: false` so the retry cron
    // never replays a send the transport refused to build, and no `status` key
    // the plain error never carried.
    expect(created?.lastError).toEqual({ retryable: false, code: "render_error" });
  });

  it("I5: charges the cap for a failed attempt, so the 21st rejected send answers 429", async () => {
    const burstAdmin = await frozenAdmin("op147-resend-failed-burst");
    const original = await seedDeliverable();
    const rowsBeforeBurst = await app.db.collection(COLLECTIONS.dispatches).countDocuments({});
    transportFailure.error = new TransportError("Transport request failed.", {
      retryable: true,
      code: "network",
    });

    for (let attempt = 1; attempt <= 20; attempt += 1) {
      const rejected = await resend(
        { dispatchId: original.toHexString(), reason: `retry ${String(attempt)}` },
        burstAdmin.cookie
      );
      const rejectedBody = (await rejected.json()) as ResendBody;
      expect(rejected.status, `resend ${String(attempt)} of the allowed 20`).toBe(200);
      expect(rejectedBody.status, `resend ${String(attempt)} of the allowed 20`).toBe("failed");
    }

    const beforeDenial = await app.db.collection(COLLECTIONS.dispatches).countDocuments({});

    const denied = await resend(
      { dispatchId: original.toHexString(), reason: "retry 21" },
      burstAdmin.cookie
    );
    const deniedBody = (await denied.json()) as ErrorBody;

    expect(denied.status).toBe(429);
    expectContractResponse(denied, deniedBody);
    expect(deniedBody.error.code).toBe("rate_limited");
    // The limiter is charged before the send, so a failed attempt spends its
    // token exactly like a successful one (§9.5's cap is on attempts).
    expect(beforeDenial).toBe(rowsBeforeBurst + 20);
    expect(await app.db.collection(COLLECTIONS.dispatches).countDocuments({})).toBe(beforeDenial);
  });

  it("I6: rolls the failed row back with the audit write, and commits both once the sink recovers", async () => {
    const failingAdmin = await frozenAdmin("op147-resend-audit-rollback");
    const original = await seedDeliverable();
    const preImage = await storedDispatch(original);
    transportFailure.error = new TransportError("Transport request timed out.", {
      retryable: true,
      code: "timeout",
    });
    // §9.1 writes the audit row inside the mutation's own transaction, so a
    // sink that rejects must abort the failed-dispatch insert with it. This is
    // the direction no other arm on this file can see: deleting `{ session }`
    // from the resend's own `insertOne` leaves every one of them green.
    auditFailure.error = new Error("audit sink unavailable");

    const rolledBack = await resend(
      { dispatchId: original.toHexString(), reason: "customer did not receive it" },
      failingAdmin.cookie
    );
    const rolledBackBody = (await rolledBack.json()) as ErrorBody;

    expect(rolledBack.status).toBe(500);
    expectContractResponse(rolledBack, rolledBackBody);
    // Neither write survives: the ledger still holds the original row only,
    // byte-for-byte unchanged, and the audit collection holds nothing. A write
    // that escaped the transaction would leave one extra dispatch row here.
    expect(await app.db.collection(COLLECTIONS.dispatches).countDocuments({})).toBe(1);
    expect(await storedDispatch(original)).toEqual(preImage);
    expect(await app.db.collection(COLLECTIONS.auditLogs).countDocuments({})).toBe(0);

    // Anti-vacuity: with the sink restored the identical call answers 200 and
    // commits both writes, so the 500 above measured the transaction and not a
    // resend the route refuses outright.
    auditFailure.error = null;
    const recovered = await resend(
      { dispatchId: original.toHexString(), reason: "customer did not receive it" },
      failingAdmin.cookie
    );
    const recoveredBody = (await recovered.json()) as ResendBody;

    expect(recovered.status).toBe(200);
    expectContractResponse(recovered, recoveredBody);
    expect(recoveredBody.status).toBe("failed");

    expect(await app.db.collection(COLLECTIONS.dispatches).countDocuments({})).toBe(2);
    const created = await storedDispatch(new ObjectId(recoveredBody.dispatchId));
    expect(created?.status).toBe("failed");
    expect(created?.lastError).toEqual({ retryable: true, code: "timeout" });

    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: "admin.notification.resend",
      target: { kind: "notification_dispatch", id: recoveredBody.dispatchId },
    });
  });
});
