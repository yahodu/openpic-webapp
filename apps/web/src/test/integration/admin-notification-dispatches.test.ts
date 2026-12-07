import { ObjectId } from "mongodb";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { GET as listDispatches } from "@/app/api/v1/admin/notification-dispatches/route";
import { GET as dispatchSummary } from "@/app/api/v1/admin/notification-dispatches/summary/route";
import { COLLECTIONS } from "@/server/db/collections";

import { makeIdentity, startTestApp, type TestApp } from "../helpers/authed-app";
import { adminRequest, signInPlatformAdmin, type AdminCaller } from "../helpers/admin-session";
import { expectContractResponse } from "../helpers/contract-response";
import { makeDispatchRow } from "../factories/dispatch-row";

/**
 * I1–I5 — the deliverability forensics read (OP-147 §1/§2, contract §9.5,
 * schema §19.5).
 *
 * The user story is *"answer why a user did not get a notification from our data
 * alone"*, and §9.5 says the dispatch ledger is *"the entire justification for
 * persisting skips"*. Two endpoints serve it:
 *
 *   - `GET /admin/notification-dispatches?userId=&typeKey=&channel=&status=&skipReason=&eventId=&from=&to=&cursor=`
 *     returns the rows, `contactHashPrefix` (six characters of the digest,
 *     never the digest and never a contact), and **never** the stored copy: not
 *     the `retainBody: false` OTP body (rule 6) and not the retained copy of a
 *     type that keeps one either — the ledger's copy exists for a redelivery,
 *     not for a support console (ADR-1011 §D4).
 *   - `GET /admin/notification-dispatches/summary?from=&to=&groupBy=typeKey|channel|skipReason`
 *     turns the same window into sent/delivered/bounce/skip rates per group.
 *
 * ## Contract expected of the implementation
 *
 * `@/app/api/v1/admin/notification-dispatches/route` exports `GET`, answering
 *
 * ```json
 * { "data": [ { "id", "userId", "eventId", "typeKey", "channelGroup", "channel",
 *               "status", "skipReason", "until", "contactHashPrefix", "templateVersion",
 *               "dedupeKey", "providerRef", "attempts", "lastError", "queuedAt",
 *               "sentAt", "deliveredAt", "failedAt", "notificationId" } ],
 *   "page": { "nextCursor": null, "hasMore": false, "limit": 40 } }
 * ```
 *
 * `until` is an ISO-8601 instant or `null`, non-null only on a `status:
 * "deferred"` row — the quiet-hours window end the release sweep may re-send it
 * after (ADR-0120, ADR-1012). `status` is the seven-value closed set of §9.5,
 * `deferred` included.
 *
 * newest-first on `queuedAt`, paged with the shared `?limit=`/`?cursor=` codec
 * (§0.8). `id`/`userId`/`eventId`/`notificationId` are 24-hex strings (or
 * `null`); the timestamps are ISO-8601 strings (or `null`). `subject` and `body`
 * are **never** in the body: the ledger's copy exists for a redelivery, not for
 * a support console, and an OTP body must not reach any reader (rule 6).
 *
 * `…/summary/route` exports `GET`, answering
 *
 * ```json
 * { "from": "<ISO>", "to": "<ISO>", "groupBy": "typeKey", "total": 7,
 *   "counts": { "queued", "sent", "delivered", "failed", "skipped", "bounced", "deferred" },
 *   "rates":  { "sent", "delivered", "bounce", "skip" },
 *   "buckets": [ { "key", "total", "counts": {...}, "rates": {...} } ] }
 * ```
 *
 * `counts` carries one key per §9.5 status, `deferred` included, and a
 * `deferred` row sits in the denominator exactly like `queued` and `failed` —
 * it is an attempt not yet made, never a send (ADR-1012).
 *
 * `from`/`to` echo the query values; `buckets` are sorted by `key` ascending and
 * carry the same `counts`/`rates` shape per group. `groupBy` defaults to
 * `typeKey`. With `groupBy=skipReason` only `status: "skipped"` rows form
 * buckets (keyed by their reason) — the other rows still count in `total` and
 * `counts`, because the rates are shares of every attempt.
 *
 * ## Assumptions recorded in ADR-1011
 *
 * The query builder, its indexed-key rule and the rate arithmetic are unit-pinned
 * (`admin-dispatch-filter.test.ts`, `admin-dispatch-summary-rates.test.ts`,
 * `admin-contact-hash-prefix.test.ts`); this file proves the handlers wire them
 * and never leak the digest, the contact or the body.
 */

/** The list envelope, as these cases read it. */
interface DispatchListBody {
  readonly data: ReadonlyArray<{
    readonly id: string;
    readonly userId: string | null;
    readonly eventId: string | null;
    readonly typeKey: string;
    readonly channelGroup: string;
    readonly channel: string;
    readonly status: string;
    readonly skipReason: string | null;
    readonly until: string | null;
    readonly contactHashPrefix: string | null;
    readonly templateVersion: number | null;
    readonly dedupeKey: string | null;
    readonly providerRef: { readonly provider: string; readonly messageId: string } | null;
    readonly attempts: number;
    readonly lastError: unknown;
    readonly queuedAt: string;
    readonly sentAt: string | null;
    readonly deliveredAt: string | null;
    readonly failedAt: string | null;
    readonly notificationId: string | null;
  }>;
  readonly page: {
    readonly nextCursor: string | null;
    readonly hasMore: boolean;
    readonly limit: number;
  };
}

/** The summary envelope, as these cases read it. */
interface DispatchSummaryBody {
  readonly from: string;
  readonly to: string;
  readonly groupBy: string;
  readonly total: number;
  readonly counts: Readonly<Record<string, number>>;
  readonly rates: Readonly<Record<string, number>>;
  readonly buckets: ReadonlyArray<{
    readonly key: string;
    readonly total: number;
    readonly counts: Readonly<Record<string, number>>;
    readonly rates: Readonly<Record<string, number>>;
  }>;
}

/** The §0.6 failure envelope, as these cases read it. */
interface ErrorBody {
  readonly error: { readonly code: string; readonly details?: { readonly fields?: string[] } };
}

/** A 64-hex digest (§19.5) whose first six characters are `a3f9e1`. */
const CONTACT_HASH = `a3f9e1${"0123456789abcdef".repeat(3)}0123456789`;

/** The window the summary cases measure; fixed so the arithmetic is exact. */
const FROM_ISO = "2026-12-01T00:00:00.000Z";
const TO_ISO = "2026-12-02T00:00:00.000Z";

let app: TestApp;
let admin: AdminCaller;

beforeAll(async () => {
  app = await startTestApp({ prefix: "op147-dispatches" });
  admin = await signInPlatformAdmin(app, "op147-dispatches-admin");
}, 120_000);

afterAll(async () => {
  await app.cleanup();
});

beforeEach(async () => {
  await Promise.all(
    [COLLECTIONS.dispatches, COLLECTIONS.auditLogs].map((name) =>
      app.db.collection(name).deleteMany({})
    )
  );
});

// The effective-window cases freeze `Date` at an anchored instant; a failed
// case must not leave that clock behind for the next one.
afterEach(() => {
  vi.useRealTimers();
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

/**
 * Call the list endpoint as the suite's admin.
 *
 * @param query - The raw query string, without the leading `?`.
 * @param cookie - The caller's session cookie.
 * @returns The response.
 */
function list(query = "", cookie: string = admin.cookie): Promise<Response> {
  return listDispatches(
    adminRequest(`/api/v1/admin/notification-dispatches${query === "" ? "" : `?${query}`}`, {
      method: "GET",
      cookie,
    })
  );
}

/**
 * Call the summary endpoint as the suite's admin.
 *
 * @param query - The raw query string, without the leading `?`.
 * @param cookie - The caller's session cookie; the effective-window cases sign
 *   in their own admin under a frozen clock.
 * @returns The response.
 */
function summary(query: string, cookie: string = admin.cookie): Promise<Response> {
  return dispatchSummary(
    adminRequest(`/api/v1/admin/notification-dispatches/summary?${query}`, {
      method: "GET",
      cookie,
    })
  );
}

/**
 * Parse a response body.
 *
 * @param response - The response to read.
 * @returns The parsed JSON body.
 */
async function bodyOf<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

describe("GET /admin/notification-dispatches — the support ledger view (§9.5)", () => {
  it("I1: finds a seeded no_verified_contact skip by the userId + typeKey filter", async () => {
    const recipient = new ObjectId();
    const target = await seedDispatch({
      userId: recipient,
      typeKey: "collab.invite.sent",
      channelGroup: "mobile",
      channel: "sms",
      status: "skipped",
      skipReason: "no_verified_contact",
      attempts: 0,
    });
    // Same recipient, a different type: the typeKey half of the filter must
    // exclude it, or the console answers the wrong question.
    await seedDispatch({ userId: recipient, typeKey: "account.welcome", status: "sent" });
    // Same type, a different recipient.
    await seedDispatch({
      userId: new ObjectId(),
      typeKey: "collab.invite.sent",
      channel: "sms",
      channelGroup: "mobile",
      status: "skipped",
      skipReason: "no_verified_contact",
    });

    const response = await list(`userId=${recipient.toHexString()}&typeKey=collab.invite.sent`);
    const body = await bodyOf<DispatchListBody>(response);

    expect(response.status).toBe(200);
    expectContractResponse(response, body);
    expect(body.data.map((row) => row.id)).toEqual([target.toHexString()]);
    expect(body.data[0]).toMatchObject({
      userId: recipient.toHexString(),
      typeKey: "collab.invite.sent",
      channelGroup: "mobile",
      channel: "sms",
      status: "skipped",
      skipReason: "no_verified_contact",
      // `until` is the deferral's own field: a skipped row carries `null`, and
      // the field is published on every row so a reader never guesses its shape.
      until: null,
      attempts: 0,
      providerRef: null,
      sentAt: null,
    });
  });

  it("I2: answers contactHashPrefix as six characters and never the digest or a contact", async () => {
    const recipient = new ObjectId();
    await seedDispatch({ userId: recipient, contactHash: CONTACT_HASH, status: "sent" });

    const response = await list(`userId=${recipient.toHexString()}`);
    const body = await bodyOf<DispatchListBody>(response);
    const serialized = JSON.stringify(body);

    expect(response.status).toBe(200);
    expectContractResponse(response, body);
    expect(body.data).toHaveLength(1);
    expect(body.data[0]?.contactHashPrefix).toBe("a3f9e1");
    expect(body.data[0]).not.toHaveProperty("contactHash");
    expect(serialized).not.toContain(CONTACT_HASH);
    // No 64-hex digest anywhere in the response, on any field.
    expect(/\b[0-9a-f]{64}\b/.test(serialized)).toBe(false);
  });

  it("I2: never returns the stored copy of a retainBody:false OTP dispatch", async () => {
    const recipient = new ObjectId();
    const code = "918273";
    await seedDispatch({
      userId: recipient,
      typeKey: "auth.otp.email.requested",
      channelGroup: "email",
      channel: "email",
      status: "sent",
      subject: "Your OpenPic verification code",
      body: `Verification code ${code}. Do not share it.`,
      contactHash: CONTACT_HASH,
    });

    const response = await list(`userId=${recipient.toHexString()}`);
    const body = await bodyOf<DispatchListBody>(response);

    expect(response.status).toBe(200);
    expectContractResponse(response, body);
    expect(body.data).toHaveLength(1);
    expect(body.data[0]).not.toHaveProperty("subject");
    expect(body.data[0]).not.toHaveProperty("body");
    expect(JSON.stringify(body)).not.toContain(code);
  });

  it("I2: never returns the stored copy of a type that retains one either", async () => {
    const recipient = new ObjectId();
    // A non-OTP type whose `retainBody` is true: the row really does store the
    // copy, and the support read must still not publish it. The code-shaped
    // string makes a leak visible even if the projection forgot the field name.
    const code = "482913";
    await seedDispatch({
      userId: recipient,
      typeKey: "account.welcome",
      channelGroup: "email",
      channel: "email",
      status: "sent",
      subject: "Welcome to OpenPic",
      body: `Your account is ready. Reference ${code}.`,
      contactHash: CONTACT_HASH,
    });

    const response = await list(`userId=${recipient.toHexString()}`);
    const body = await bodyOf<DispatchListBody>(response);

    expect(response.status).toBe(200);
    expectContractResponse(response, body);
    expect(body.data).toHaveLength(1);
    expect(body.data[0]).not.toHaveProperty("subject");
    expect(body.data[0]).not.toHaveProperty("body");
    expect(JSON.stringify(body)).not.toContain("Welcome to OpenPic");
    expect(JSON.stringify(body)).not.toContain(code);
  });

  it("I3: pages newest-first and follows nextCursor without repeating or skipping a row", async () => {
    const recipient = new ObjectId();
    const now = Date.now();
    const newest = await seedDispatch({ userId: recipient, queuedAt: new Date(now - 60_000) });
    const middle = await seedDispatch({ userId: recipient, queuedAt: new Date(now - 120_000) });
    const oldest = await seedDispatch({ userId: recipient, queuedAt: new Date(now - 180_000) });

    const first = await list(`userId=${recipient.toHexString()}&limit=2`);
    const firstBody = await bodyOf<DispatchListBody>(first);

    expect(first.status).toBe(200);
    expectContractResponse(first, firstBody);
    expect(firstBody.page).toEqual({ nextCursor: expect.any(String), hasMore: true, limit: 2 });
    expect(firstBody.data.map((row) => row.id)).toEqual([
      newest.toHexString(),
      middle.toHexString(),
    ]);

    const cursor = firstBody.page.nextCursor ?? "";
    const second = await list(`userId=${recipient.toHexString()}&limit=2&cursor=${cursor}`);
    const secondBody = await bodyOf<DispatchListBody>(second);

    expect(second.status).toBe(200);
    expect(secondBody.page).toEqual({ nextCursor: null, hasMore: false, limit: 2 });
    expect(secondBody.data.map((row) => row.id)).toEqual([oldest.toHexString()]);
  });

  it("I4: combines status and skipReason with AND, and an unrelated status matches nothing", async () => {
    const recipient = new ObjectId();
    const wanted = await seedDispatch({
      userId: recipient,
      status: "skipped",
      skipReason: "suppressed",
    });
    await seedDispatch({ userId: recipient, status: "skipped", skipReason: "user_opt_out" });
    await seedDispatch({ userId: recipient, status: "sent", skipReason: null });

    const matched = await list(
      `userId=${recipient.toHexString()}&status=skipped&skipReason=suppressed`
    );
    const matchedBody = await bodyOf<DispatchListBody>(matched);

    expect(matched.status).toBe(200);
    expect(matchedBody.data.map((row) => row.id)).toEqual([wanted.toHexString()]);

    const missed = await list(`userId=${recipient.toHexString()}&status=bounced`);
    const missedBody = await bodyOf<DispatchListBody>(missed);

    expect(missed.status).toBe(200);
    expect(missedBody.data).toEqual([]);
  });

  it("I4: bounds the window with from and to, inclusive at both ends", async () => {
    const recipient = new ObjectId();
    const inside = await seedDispatch({ userId: recipient, queuedAt: new Date(FROM_ISO) });
    await seedDispatch({
      userId: recipient,
      queuedAt: new Date(new Date(FROM_ISO).getTime() - 1),
    });
    await seedDispatch({
      userId: recipient,
      queuedAt: new Date(new Date(TO_ISO).getTime() + 1),
    });

    const response = await list(`userId=${recipient.toHexString()}&from=${FROM_ISO}&to=${TO_ISO}`);
    const body = await bodyOf<DispatchListBody>(response);

    expect(response.status).toBe(200);
    expect(body.data.map((row) => row.id)).toEqual([inside.toHexString()]);
  });

  it("I5: refuses a malformed userId with 422 validation_failed naming the field", async () => {
    const response = await list("userId=not-an-id");
    const body = await bodyOf<ErrorBody>(response);

    expect(response.status).toBe(422);
    expectContractResponse(response, body);
    expect(body.error.code).toBe("validation_failed");
    expect(body.error.details?.fields).toEqual(["userId"]);
  });

  it("I5: pages 40 rows by default", async () => {
    const recipient = new ObjectId();
    await Promise.all(Array.from({ length: 41 }, () => seedDispatch({ userId: recipient })));

    const response = await list(`userId=${recipient.toHexString()}`);
    const body = await bodyOf<DispatchListBody>(response);

    expect(response.status).toBe(200);
    expect(body.page).toEqual({ nextCursor: expect.any(String), hasMore: true, limit: 40 });
    expect(body.data).toHaveLength(40);
  });
});

describe("a deferred dispatch — the ledger's quiet-hours scheduling state (§9.5)", () => {
  /** The quiet-hours window end the release sweep may re-send after. */
  const UNTIL = new Date("2026-12-01T09:00:00.000Z");

  it("I7: serves a deferred row by status=deferred with its until and a null skipReason", async () => {
    const recipient = new ObjectId();
    const deferred = await seedDispatch({
      userId: recipient,
      typeKey: "collab.invite.sent",
      status: "deferred",
      skipReason: null,
      until: UNTIL,
    });
    await seedDispatch({ userId: recipient, typeKey: "account.welcome", status: "sent" });

    // The filter is the whole point: a `deferred` row that the list returns but
    // the filter refuses leaves support with no query that reaches it.
    const filtered = await list(`userId=${recipient.toHexString()}&status=deferred`);
    const filteredBody = await bodyOf<DispatchListBody>(filtered);

    expect(filtered.status).toBe(200);
    expectContractResponse(filtered, filteredBody);
    expect(filteredBody.data.map((row) => row.id)).toEqual([deferred.toHexString()]);
    expect(filteredBody.data[0]).toMatchObject({
      status: "deferred",
      skipReason: null,
      until: UNTIL.toISOString(),
    });

    // And the same row is answerable without a filter — the unfiltered read must
    // stay `200`, not become a `422` because the ledger holds a seventh status.
    const unfiltered = await list(`userId=${recipient.toHexString()}`);
    const unfilteredBody = await bodyOf<DispatchListBody>(unfiltered);
    const served = unfilteredBody.data.find((row) => row.id === deferred.toHexString());

    expect(unfiltered.status).toBe(200);
    expectContractResponse(unfiltered, unfilteredBody);
    expect(served?.status).toBe("deferred");
    expect(served?.skipReason).toBeNull();
    expect(served?.until).toBe(UNTIL.toISOString());
  });

  it("I7: counts a deferred row as deferred and in the rate denominator, never as a send", async () => {
    const window = { queuedAt: new Date("2026-12-01T12:00:00.000Z") };
    await seedDispatch({ ...window, typeKey: "collab.invite.sent", status: "sent" });
    await seedDispatch({
      ...window,
      typeKey: "collab.invite.sent",
      status: "deferred",
      skipReason: null,
      until: UNTIL,
    });

    const response = await summary(`from=${FROM_ISO}&to=${TO_ISO}&groupBy=typeKey`);
    const body = await bodyOf<DispatchSummaryBody>(response);

    expect(response.status).toBe(200);
    expectContractResponse(response, body);
    expect(body.total).toBe(2);
    expect(body.counts.sent).toBe(1);
    expect(body.counts.deferred).toBe(1);
    // 1 of 2 attempts, not 1 of 1: a deferral is an attempt not yet made.
    expect(body.rates.sent).toBe(0.5);
    // The bucket's own `total` counts every attempt it holds, the deferred one
    // included — it is the sum of the bucket's `counts`, never a send count.
    expect(body.buckets).toEqual([
      {
        key: "collab.invite.sent",
        total: 2,
        counts: {
          queued: 0,
          sent: 1,
          delivered: 0,
          failed: 0,
          skipped: 0,
          bounced: 0,
          deferred: 1,
        },
        rates: { sent: 0.5, delivered: 0, bounce: 0, skip: 0 },
      },
    ]);
  });
});

describe("GET /admin/notification-dispatches/summary — deliverability rates (§9.5)", () => {
  beforeEach(async () => {
    const window = { queuedAt: new Date("2026-12-01T12:00:00.000Z") };
    await Promise.all([
      ...Array.from({ length: 3 }, () =>
        seedDispatch({ ...window, typeKey: "attendee.matches.new", status: "sent" })
      ),
      seedDispatch({
        ...window,
        typeKey: "attendee.matches.new",
        status: "skipped",
        skipReason: "no_verified_contact",
      }),
      seedDispatch({ ...window, typeKey: "attendee.matches.new", status: "bounced" }),
      ...Array.from({ length: 2 }, () =>
        seedDispatch({ ...window, typeKey: "collab.invite.sent", status: "failed" })
      ),
      // Outside the window: must not reach a count.
      ...Array.from({ length: 4 }, () =>
        seedDispatch({
          typeKey: "collab.invite.sent",
          status: "sent",
          queuedAt: new Date("2026-11-01T00:00:00.000Z"),
        })
      ),
    ]);
  });

  it("I6: groups the window by typeKey with counts and rates over every attempt", async () => {
    const response = await summary(`from=${FROM_ISO}&to=${TO_ISO}&groupBy=typeKey`);
    const body = await bodyOf<DispatchSummaryBody>(response);

    expect(response.status).toBe(200);
    expectContractResponse(response, body);
    expect(body).toEqual({
      from: FROM_ISO,
      to: TO_ISO,
      groupBy: "typeKey",
      total: 7,
      counts: { queued: 0, sent: 3, delivered: 0, failed: 2, skipped: 1, bounced: 1, deferred: 0 },
      rates: { sent: 0.4286, delivered: 0, bounce: 0.1429, skip: 0.1429 },
      buckets: [
        {
          key: "attendee.matches.new",
          total: 5,
          counts: {
            queued: 0,
            sent: 3,
            delivered: 0,
            failed: 0,
            skipped: 1,
            bounced: 1,
            deferred: 0,
          },
          rates: { sent: 0.6, delivered: 0, bounce: 0.2, skip: 0.2 },
        },
        {
          key: "collab.invite.sent",
          total: 2,
          counts: {
            queued: 0,
            sent: 0,
            delivered: 0,
            failed: 2,
            skipped: 0,
            bounced: 0,
            deferred: 0,
          },
          rates: { sent: 0, delivered: 0, bounce: 0, skip: 0 },
        },
      ],
    });
  });

  it("I6: defaults groupBy to typeKey", async () => {
    const explicit = await summary(`from=${FROM_ISO}&to=${TO_ISO}&groupBy=typeKey`);
    const implicit = await summary(`from=${FROM_ISO}&to=${TO_ISO}`);

    const explicitBody = await bodyOf<DispatchSummaryBody>(explicit);
    const implicitBody = await bodyOf<DispatchSummaryBody>(implicit);

    expect(implicit.status).toBe(200);
    expect(implicitBody).toEqual(explicitBody);
  });

  it("I6: groups by skipReason over the skipped rows only, keeping every row in the total", async () => {
    const response = await summary(`from=${FROM_ISO}&to=${TO_ISO}&groupBy=skipReason`);
    const body = await bodyOf<DispatchSummaryBody>(response);

    expect(response.status).toBe(200);
    expectContractResponse(response, body);
    expect(body.groupBy).toBe("skipReason");
    expect(body.total).toBe(7);
    expect(body.buckets).toEqual([
      {
        key: "no_verified_contact",
        total: 1,
        counts: {
          queued: 0,
          sent: 0,
          delivered: 0,
          failed: 0,
          skipped: 1,
          bounced: 0,
          deferred: 0,
        },
        rates: { sent: 0, delivered: 0, bounce: 0, skip: 1 },
      },
    ]);
  });

  it("I6: groups by channel", async () => {
    const response = await summary(`from=${FROM_ISO}&to=${TO_ISO}&groupBy=channel`);
    const body = await bodyOf<DispatchSummaryBody>(response);

    expect(response.status).toBe(200);
    expect(body.buckets.map((bucket) => bucket.key)).toEqual(["email"]);
    expect(body.buckets[0]?.total).toBe(7);
  });

  it("I6: answers a zeroed window with no buckets when nothing was queued in it", async () => {
    const emptyFrom = "2025-01-01T00:00:00.000Z";
    const emptyTo = "2025-01-02T00:00:00.000Z";

    const response = await summary(`from=${emptyFrom}&to=${emptyTo}`);
    const body = await bodyOf<DispatchSummaryBody>(response);

    expect(response.status).toBe(200);
    expectContractResponse(response, body);
    expect(body).toEqual({
      from: emptyFrom,
      to: emptyTo,
      groupBy: "typeKey",
      total: 0,
      counts: {
        queued: 0,
        sent: 0,
        delivered: 0,
        failed: 0,
        skipped: 0,
        bounced: 0,
        deferred: 0,
      },
      rates: { sent: 0, delivered: 0, bounce: 0, skip: 0 },
      buckets: [],
    });
  });

  it("I6: refuses a groupBy outside typeKey, channel and skipReason with 422", async () => {
    const response = await summary(`from=${FROM_ISO}&to=${TO_ISO}&groupBy=status`);
    const body = await bodyOf<ErrorBody>(response);

    expect(response.status).toBe(422);
    expectContractResponse(response, body);
    expect(body.error.code).toBe("validation_failed");
    expect(body.error.details?.fields).toEqual(["groupBy"]);
  });

  it("I6: refuses a malformed from instant with 422 naming the field", async () => {
    const response = await summary("from=yesterday&to=2026-12-02T00:00:00.000Z");
    const body = await bodyOf<ErrorBody>(response);

    expect(response.status).toBe(422);
    expectContractResponse(response, body);
    expect(body.error.code).toBe("validation_failed");
    expect(body.error.details?.fields).toEqual(["from"]);
  });
});

describe("the admin label on the forensics reads (§9.1)", () => {
  /** Each read endpoint's handler, so a refusal is proven on the real module. */
  const READS: ReadonlyArray<readonly [string, (request: Request) => Promise<Response>]> = [
    ["/api/v1/admin/notification-dispatches", listDispatches],
    ["/api/v1/admin/notification-dispatches/summary", dispatchSummary],
  ];

  it.each(READS)("refuses an unauthenticated read of %s with 401", async (_path, handler) => {
    const response = await handler(
      adminRequest("/api/v1/admin/notification-dispatches", { method: "GET", cookie: undefined })
    );
    const body = await bodyOf<ErrorBody>(response);

    expect(response.status).toBe(401);
    expectContractResponse(response, body);
  });

  it.each(READS)("refuses a signed-in non-admin's read of %s with 403", async (_path, handler) => {
    const member = await app.signIn(makeIdentity("op147-dispatches-member"));
    const response = await handler(
      adminRequest("/api/v1/admin/notification-dispatches", {
        method: "GET",
        cookie: member.cookie,
      })
    );
    const body = await bodyOf<ErrorBody>(response);

    expect(response.status).toBe(403);
    expectContractResponse(response, body);
    expect(body.error.code).toBe("forbidden");
  });

  it.each(READS)(
    "refuses a platform admin whose account never enrolled a second factor a read of %s with 403 admin_2fa_required",
    async (_path, handler) => {
      const noSecondFactor = await signInPlatformAdmin(app, "op147-dispatches-no-2fa", {
        twoFactor: false,
      });

      const response = await handler(
        adminRequest("/api/v1/admin/notification-dispatches", {
          method: "GET",
          cookie: noSecondFactor.cookie,
        })
      );
      const body = await bodyOf<ErrorBody>(response);

      expect(response.status).toBe(403);
      expectContractResponse(response, body);
      expect(body.error.code).toBe("admin_2fa_required");
    }
  );
});

/**
 * The summary's closed effective window (ADR-1025 §D2,
 * finding F2 of the OP-147 landing review).
 *
 * The summary shipped with an **optional** `from`/`to`: an operator who omits
 * both groups every row in the 180-day retention window, and the answer echoes
 * `from: ""` / `to: ""` for boundaries that were never applied. The decision is
 * that the summary always aggregates a **closed** window — `to` the supplied
 * boundary or the clock, `from` the supplied boundary or `to − 7 days` — merges
 * both effective boundaries into the `queuedAt` range, and echoes the effective
 * boundary: a supplied value **verbatim**, a computed one as its ISO-8601 UTC
 * `toISOString()`. There is no maximum-range `422`: the TTL already bounds the
 * data.
 *
 * The clock is frozen at {@link SUMMARY_NOW} **before** the caller signs in,
 * because the session is minted from the same `Date`.
 */
describe("GET /admin/notification-dispatches/summary — the closed effective window (§9.5)", () => {
  /** The instant every effective-window case runs at. */
  const SUMMARY_NOW = new Date("2027-01-15T12:00:00.000Z");

  /** One hour in milliseconds. */
  const HOUR_MS = 60 * 60 * 1000;

  /** One day in milliseconds. */
  const DAY_MS = 24 * HOUR_MS;

  /** The default window: the last seven days. */
  const SEVEN_DAYS_MS = 7 * DAY_MS;

  /**
   * Freeze the clock at {@link SUMMARY_NOW}, sign in a fresh admin and drop the
   * arrange's own dispatch rows.
   *
   * The sign-in is the real email-OTP handshake and its send is itself a
   * dispatch, which would otherwise be inside the window under test.
   *
   * @param handle - The identity suffix the harness builds the admin from.
   * @returns The signed-in caller.
   */
  async function windowedAdmin(handle: string): Promise<AdminCaller> {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(SUMMARY_NOW);
    const caller = await signInPlatformAdmin(app, handle);
    await app.db.collection(COLLECTIONS.dispatches).deleteMany({});
    return caller;
  }

  it("I8: defaults to the last 7 days and echoes both computed boundaries", async () => {
    const caller = await windowedAdmin("op147-summary-default");
    await seedDispatch({
      typeKey: "collab.invite.sent",
      status: "sent",
      queuedAt: new Date(SUMMARY_NOW.getTime() - HOUR_MS),
    });
    await seedDispatch({
      typeKey: "collab.invite.sent",
      status: "sent",
      queuedAt: new Date(SUMMARY_NOW.getTime() - 8 * DAY_MS),
    });

    const response = await summary("", caller.cookie);
    const body = await bodyOf<DispatchSummaryBody>(response);

    expect(response.status).toBe(200);
    expectContractResponse(response, body);
    // The window is closed without a query: `to` is the clock and `from` is
    // seven days before it, both echoed as ISO-8601 UTC — never `""`.
    expect(body.from).toBe(new Date(SUMMARY_NOW.getTime() - SEVEN_DAYS_MS).toISOString());
    expect(body.to).toBe(SUMMARY_NOW.toISOString());
    expect(body.groupBy).toBe("typeKey");
    // The 8-day-old row is outside the default window; the 1-hour-old one is in.
    expect(body.total).toBe(1);
    expect(body.buckets.map((bucket) => bucket.key)).toEqual(["collab.invite.sent"]);
    expect(body.buckets[0]?.total).toBe(1);
  });

  it("I8: keeps a supplied from and closes the window at the clock", async () => {
    const caller = await windowedAdmin("op147-summary-from-only");
    const fromIso = new Date(SUMMARY_NOW.getTime() - 30 * DAY_MS).toISOString();
    await seedDispatch({
      typeKey: "collab.invite.sent",
      status: "sent",
      queuedAt: new Date(SUMMARY_NOW.getTime() - 8 * DAY_MS),
    });
    await seedDispatch({
      typeKey: "account.welcome",
      status: "sent",
      queuedAt: new Date(SUMMARY_NOW.getTime() - HOUR_MS),
    });

    const response = await summary(`from=${fromIso}`, caller.cookie);
    const body = await bodyOf<DispatchSummaryBody>(response);

    expect(response.status).toBe(200);
    expectContractResponse(response, body);
    expect(body.from).toBe(fromIso);
    expect(body.to).toBe(SUMMARY_NOW.toISOString());
    // 30 days back reaches the 8-day-old row that the default window excluded.
    expect(body.total).toBe(2);
    expect(body.buckets.map((bucket) => bucket.key)).toEqual([
      "account.welcome",
      "collab.invite.sent",
    ]);
  });

  it("I8: derives from as to − 7 days when only to is supplied", async () => {
    const caller = await windowedAdmin("op147-summary-to-only");
    const toIso = new Date(SUMMARY_NOW.getTime() - 8 * DAY_MS).toISOString();
    await seedDispatch({
      typeKey: "collab.invite.sent",
      status: "sent",
      queuedAt: new Date(SUMMARY_NOW.getTime() - 8 * DAY_MS),
    });
    await seedDispatch({
      typeKey: "account.welcome",
      status: "sent",
      queuedAt: new Date(SUMMARY_NOW.getTime() - HOUR_MS),
    });

    const response = await summary(`to=${toIso}`, caller.cookie);
    const body = await bodyOf<DispatchSummaryBody>(response);

    expect(response.status).toBe(200);
    expectContractResponse(response, body);
    expect(body.to).toBe(toIso);
    expect(body.from).toBe(
      new Date(SUMMARY_NOW.getTime() - 8 * DAY_MS - SEVEN_DAYS_MS).toISOString()
    );
    // The window ends eight days ago, so the hour-old row is outside it.
    expect(body.total).toBe(1);
    expect(body.buckets.map((bucket) => bucket.key)).toEqual(["collab.invite.sent"]);
  });

  it("I8: treats a blank from and to as absent and answers the default window", async () => {
    const caller = await windowedAdmin("op147-summary-blank");
    await seedDispatch({
      typeKey: "collab.invite.sent",
      status: "sent",
      queuedAt: new Date(SUMMARY_NOW.getTime() - HOUR_MS),
    });
    await seedDispatch({
      typeKey: "collab.invite.sent",
      status: "sent",
      queuedAt: new Date(SUMMARY_NOW.getTime() - 8 * DAY_MS),
    });

    const blank = await summary("from=&to=", caller.cookie);
    const blankBody = await bodyOf<DispatchSummaryBody>(blank);

    expect(blank.status).toBe(200);
    expectContractResponse(blank, blankBody);
    // Blank is not a supplied boundary: it must never echo as `""`.
    expect(blankBody.from).toBe(new Date(SUMMARY_NOW.getTime() - SEVEN_DAYS_MS).toISOString());
    expect(blankBody.to).toBe(SUMMARY_NOW.toISOString());
    expect(blankBody.total).toBe(1);

    const implicit = await summary("", caller.cookie);
    expect(await bodyOf<DispatchSummaryBody>(implicit)).toEqual(blankBody);
  });

  it("I8: echoes a supplied boundary verbatim, never re-serialized", async () => {
    const caller = await windowedAdmin("op147-summary-echo");
    // An ISO instant with a +05:30 offset: the same moment as 2027-01-09T18:30Z,
    // but not the form `toISOString()` would produce.
    const suppliedFrom = "2027-01-10T00:00:00.000+05:30";
    const suppliedTo = "2027-01-12T00:00:00.000Z";
    await seedDispatch({
      typeKey: "collab.invite.sent",
      status: "sent",
      queuedAt: new Date("2027-01-11T00:00:00.000Z"),
    });

    const response = await summary(
      `from=${encodeURIComponent(suppliedFrom)}&to=${suppliedTo}`,
      caller.cookie
    );
    const body = await bodyOf<DispatchSummaryBody>(response);

    expect(response.status).toBe(200);
    expectContractResponse(response, body);
    expect(body.from).toBe(suppliedFrom);
    expect(body.to).toBe(suppliedTo);
    expect(body.total).toBe(1);
  });

  it("I8: counts a row queued exactly at from and drops the millisecond before it", async () => {
    const caller = await windowedAdmin("op147-summary-lower-bound");
    const fromIso = new Date(SUMMARY_NOW.getTime() - 2 * DAY_MS).toISOString();
    const toIso = SUMMARY_NOW.toISOString();
    const fromInstant = new Date(fromIso);
    // The boundary row and its immediate predecessor, a millisecond apart. The
    // window is inclusive at `from` (§9.5's `$gte`), so only the first is in it.
    await seedDispatch({
      typeKey: "account.welcome",
      status: "sent",
      queuedAt: fromInstant,
    });
    await seedDispatch({
      typeKey: "collab.invite.sent",
      status: "sent",
      queuedAt: new Date(fromInstant.getTime() - 1),
    });

    const response = await summary(`from=${fromIso}&to=${toIso}`, caller.cookie);
    const body = await bodyOf<DispatchSummaryBody>(response);

    expect(response.status).toBe(200);
    expectContractResponse(response, body);
    expect(body.from).toBe(fromIso);
    expect(body.to).toBe(toIso);
    // A `$gt` at `from` would answer 0 here and an unfiltered window 2; only
    // an inclusive lower bound answers exactly the boundary row.
    expect(body.total).toBe(1);
    expect(body.counts.sent).toBe(1);
    expect(body.buckets).toEqual([
      {
        key: "account.welcome",
        total: 1,
        counts: {
          queued: 0,
          sent: 1,
          delivered: 0,
          failed: 0,
          skipped: 0,
          bounced: 0,
          deferred: 0,
        },
        rates: { sent: 1, delivered: 0, bounce: 0, skip: 0 },
      },
    ]);
  });
});

/**
 * `queuedAt` is a read-side degradation, never a write permission (the OP-147
 * ADR-1025 §D3, finding F3 of the OP-147 landing review).
 *
 * Schema §19.5 requires the writer to set `queuedAt` on every row. A legacy or
 * hand-edited row that violates that requirement must not 500 the whole page:
 * the list row's `queuedAt` becomes `string | null` (mapped through
 * `isoOrNull`), and the cursor key extractor degrades to `0` so a page that
 * ends on a corrupt row still answers `200`. The accepted consequence, recorded
 * in ADR-1025, is that such a page is terminal for the
 * `queuedAt`-keyed continuation.
 */
describe("GET /admin/notification-dispatches — a corrupt queuedAt (§9.5)", () => {
  /**
   * Insert one dispatch row that violates §19.5 by carrying no `queuedAt`.
   *
   * @param overrides - The fields the case is about.
   * @param id - An explicit 24-hex `_id`, so a case can pin the sort order of
   *   two rows that carry no `queuedAt` at all.
   * @returns The inserted row's `_id`.
   */
  async function seedRowWithoutQueuedAt(
    overrides: Parameters<typeof makeDispatchRow>[0] = {},
    id?: string
  ): Promise<ObjectId> {
    const row = makeDispatchRow(overrides);
    delete row.queuedAt;
    if (id !== undefined) {
      row._id = new ObjectId(id);
    }
    const result = await app.db.collection(COLLECTIONS.dispatches).insertOne(row);
    return result.insertedId;
  }

  it("I9: serves the corrupt row with queuedAt null and leaves the valid row unchanged", async () => {
    const recipient = new ObjectId();
    const queuedAt = new Date("2026-12-01T00:00:00.000Z");
    const valid = await seedDispatch({
      userId: recipient,
      typeKey: "account.welcome",
      status: "sent",
      queuedAt,
    });
    const corrupt = await seedRowWithoutQueuedAt({
      userId: recipient,
      typeKey: "collab.invite.sent",
      status: "sent",
    });

    const response = await list(`userId=${recipient.toHexString()}`);
    const body = await bodyOf<DispatchListBody>(response);

    expect(response.status).toBe(200);
    expectContractResponse(response, body);
    expect(body.data.map((row) => row.id)).toEqual([valid.toHexString(), corrupt.toHexString()]);
    const served = body.data.find((row) => row.id === corrupt.toHexString());
    // One null cell, not a failed page: the fault is surfaced, not swallowed
    // into a 500 for every other row on it.
    expect(served?.queuedAt).toBeNull();
    expect(served?.typeKey).toBe("collab.invite.sent");
    expect(body.data.find((row) => row.id === valid.toHexString())?.queuedAt).toBe(
      queuedAt.toISOString()
    );
  });

  it("I9: answers 200 when the page ends on the corrupt row and its cursor is terminal", async () => {
    const recipient = new ObjectId();
    const newest = await seedDispatch({
      userId: recipient,
      queuedAt: new Date("2026-12-02T00:00:00.000Z"),
    });
    // Two rows with no `queuedAt`: MongoDB sorts a missing field last (desc),
    // and their `_id` tiebreak puts the higher id first. With `limit=2` the
    // page is `[newest, corruptHigh]`, so the cursor key is extracted from a row
    // that has no `queuedAt` — the second dereference the decision hardens.
    const corruptHigh = await seedRowWithoutQueuedAt(
      { userId: recipient },
      "660000000000000000000002"
    );
    await seedRowWithoutQueuedAt({ userId: recipient }, "660000000000000000000001");

    const first = await list(`userId=${recipient.toHexString()}&limit=2`);
    const firstBody = await bodyOf<DispatchListBody>(first);

    expect(first.status).toBe(200);
    expectContractResponse(first, firstBody);
    expect(firstBody.data.map((row) => row.id)).toEqual([
      newest.toHexString(),
      corruptHigh.toHexString(),
    ]);
    expect(firstBody.data[1]?.queuedAt).toBeNull();
    expect(firstBody.page).toMatchObject({ hasMore: true, limit: 2 });
    const cursor = firstBody.page.nextCursor;
    expect(typeof cursor).toBe("string");

    const second = await list(`userId=${recipient.toHexString()}&limit=2&cursor=${cursor ?? ""}`);
    const secondBody = await bodyOf<DispatchListBody>(second);

    // The continuation is answered, not 500, and — per ADR-1025
    // §D3 — it is terminal for the `queuedAt`-keyed walk: the degraded key
    // (epoch) matches no row, so a corrupt row is never re-served and no cursor
    // follows it.
    expect(second.status).toBe(200);
    expectContractResponse(second, secondBody);
    expect(secondBody.data).toEqual([]);
    expect(secondBody.page).toEqual({ nextCursor: null, hasMore: false, limit: 2 });
  });
});
