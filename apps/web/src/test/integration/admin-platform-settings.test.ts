import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { GET as getSettings, PATCH as patchSettings } from "@/app/api/v1/admin/settings/route";
import { computeGraceEndsAt } from "@/server/billing/webhook-projection";
import { COLLECTIONS } from "@/server/db/collections";
import {
  getPlatformSettings,
  invalidatePlatformSettings,
  PLATFORM_SETTINGS_COLLECTION,
  PLATFORM_SETTINGS_DEFAULTS,
  seedPlatformSettings,
} from "@/server/settings/platform-settings";

import { makeIdentity, startTestApp, type SignedInUser, type TestApp } from "../helpers/authed-app";
import { adminRequest, signInPlatformAdmin, type AdminCaller } from "../helpers/admin-session";
import { expectContractResponse } from "../helpers/contract-response";

/**
 * Integration / contract — `GET`/`PATCH /api/v1/admin/settings` (OP-151,
 * contract §9.10, schema §20.4; ADR-1021).
 *
 * The user story is *tunables change without a deploy*, and §9.10 wraps one
 * endpoint pair around one document. What makes it safe is not the read but the
 * write, and three of its properties can only be observed at the database and
 * route boundary:
 *
 *   1. **the guard is a combination, not a field.** `gracePeriodDays` and
 *      `reminderDays` are each legal alone; merging a legal `gracePeriodDays`
 *      into a legal schedule can still schedule a reminder after the window.
 *      The route must refuse the *stored* state, not the request body.
 *   2. **concurrent edits are detected.** `If-Match` is required (§9.10), so a
 *      missing header is `428 precondition_required` and a stale one is
 *      `412 etag_mismatch` with `details.currentETag`; neither writes.
 *   3. **the next read sees the change.** The settings read path is cached
 *      (OP-82), so a `PATCH` that only writes the row would leave every other
 *      consumer — and this process — serving the old number for up to the TTL.
 *
 * ## Contract expected of the implementation
 *
 * - `@/app/api/v1/admin/settings/route` exports `GET` and `PATCH`:
 *   `GET` → `200` with the §9.10 document (`_id` projected away) and an `ETag`
 *   equal to `platformSettingsETag(stored.updatedAt)`.
 * - The first `GET` on a database with no singleton writes the documented
 *   defaults once and answers that row's tag, so a client has something to
 *   `If-Match` (E1 depends on it: the e2e environment has no settings seed and
 *   no database handle).
 * - `PATCH` body `{ reason, ...partialSettings }`; `reason` is required (§9.10 +
 *   §9.1 → `422 reason_required`), the patch is deep-merged and the **whole**
 *   document validated (`422 setting_out_of_range` with Appendix A.2's
 *   `{ key, min, max }` for a bounded scalar, and the shipped
 *   `{ key: "dunning.reminderDays", index, day, problem }` for a schedule), a
 *   refused patch writes nothing, and an accepted one stamps
 *   `updatedAt`/`updatedByUserId = <acting admin id>`, writes one `auditLogs`
 *   row and returns the new document with its new `ETag`.
 * - The write invalidates the settings read cache, so the very next
 *   `getPlatformSettings()` in this process answers the new value without any
 *   further invalidation — which is what I4 measures.
 *
 * ## Assumptions recorded in ADR-1021
 *
 * - **`GET` seeds the singleton.** §20.4's read path degrades to the documented
 *   defaults with a fabricated `updatedAt`, which would make every tag a client
 *   read stale by the time it patches. Seeding once on the admin read is the
 *   create-only seed the deploy already runs, and it is the only way the e2e
 *   (no database handle) can obtain a matchable tag.
 * - **"The next read" of the grace computation is `getPlatformSettings()` +
 *   `computeGraceEndsAt()`.** No checkout route computes a grace window from
 *   settings today: `POST …/billing/checkout` stores `gracePeriodEndsAt: null`
 *   and the window is opened when a charge fails (`computeGraceEndsAt(failedAt,
 *   settings)` in the webhook projection). I4 therefore pins the pair the
 *   billing flow actually runs, not a route that does not exist.
 */

/** The reason every admitted settings mutation carries (§9.1, §9.10). */
const REASON = "Tighten the dunning grace window after the incident review.";

/** The grace length I4 patches to; legal against the stored reminder schedule. */
const PATCHED_GRACE_DAYS = 21;

/** The stored singleton, narrowed to the fields these cases inspect. */
interface StoredSettings {
  readonly _id: string;
  readonly dunning: { readonly gracePeriodDays: number; readonly reminderDays: readonly number[] };
  readonly notifications: { readonly pollIntervalSeconds: number };
  readonly updatedAt: string;
  readonly updatedByUserId: string | null;
}

/** The §9.10 document as these cases read it. */
interface SettingsBody {
  readonly dunning: { readonly gracePeriodDays: number; readonly reminderDays: readonly number[] };
  readonly notifications: { readonly pollIntervalSeconds: number };
  readonly updatedAt: string;
  readonly updatedByUserId: string | null;
}

let app: TestApp;

beforeAll(async () => {
  app = await startTestApp({ prefix: "op151-settings" });
}, 120_000);

afterAll(async () => {
  await app.cleanup();
});

beforeEach(async () => {
  await Promise.all([
    app.db.collection(PLATFORM_SETTINGS_COLLECTION).deleteMany({}),
    app.db.collection(COLLECTIONS.auditLogs).deleteMany({}),
  ]);
  invalidatePlatformSettings();
});

/** The singleton collection, with its string `_id` typed. */
function settingsCollection() {
  return app.db.collection<StoredSettings>(PLATFORM_SETTINGS_COLLECTION);
}

/** Seed the documented singleton and return the stored row. */
async function seedSingleton(): Promise<StoredSettings> {
  await seedPlatformSettings({ db: app.db });
  const stored = await settingsCollection().findOne({ _id: "singleton" });
  if (stored === null) {
    throw new Error("seedPlatformSettings wrote no singleton");
  }
  return stored;
}

/** A `GET /api/v1/admin/settings` request. */
function settingsGet(cookie?: string): Request {
  return adminRequest("/api/v1/admin/settings", {
    method: "GET",
    ...(cookie === undefined ? {} : { cookie }),
  });
}

/** A `PATCH /api/v1/admin/settings` request, `If-Match` optional. */
function requestSettingsPatch(
  admin: AdminCaller | undefined,
  body: unknown,
  options: { readonly ifMatch?: string; readonly cookie?: string } = {}
): Request {
  return adminRequest("/api/v1/admin/settings", {
    method: "PATCH",
    body,
    ...(options.ifMatch === undefined ? {} : { headers: { "if-match": options.ifMatch } }),
    cookie: options.cookie ?? admin?.cookie,
  });
}

describe("the settings routes are admin-labelled (§9.1)", () => {
  it("answers 401 authentication_required for a GET without a session", async () => {
    const response = await getSettings(settingsGet());

    expect(response.status).toBe(401);
    const body: unknown = await response.clone().json();
    expectContractResponse(response, body);
    expect(body).toMatchObject({ error: { code: "authentication_required" } });
  });

  it("answers 403 forbidden for a signed-in user who is not a platform admin", async () => {
    const client: SignedInUser = await app.signIn(makeIdentity("op151-settings-client"));

    const response = await getSettings(settingsGet(client.cookie));

    expect(response.status).toBe(403);
    const body: unknown = await response.clone().json();
    expectContractResponse(response, body);
    expect(body).toMatchObject({ error: { code: "forbidden" } });
  });
});

describe("I0: GET /admin/settings serves the singleton and its updatedAt-derived ETag", () => {
  it("I0: the first GET seeds the documented defaults once and answers their tag", async () => {
    const admin = await signInPlatformAdmin(app, "op151-settings-seed");

    const response = await getSettings(settingsGet(admin.cookie));

    expect(response.status).toBe(200);
    const body = (await response.clone().json()) as SettingsBody;
    expectContractResponse(response, body);

    expect(body.dunning).toEqual(PLATFORM_SETTINGS_DEFAULTS.dunning);
    expect(body.notifications).toEqual(PLATFORM_SETTINGS_DEFAULTS.notifications);

    const stored = await settingsCollection().findOne({ _id: "singleton" });
    expect(await settingsCollection().countDocuments({})).toBe(1);
    expect(stored?.dunning).toEqual(PLATFORM_SETTINGS_DEFAULTS.dunning);
    expect(response.headers.get("etag")).toBe(`"${String(Date.parse(String(stored?.updatedAt)))}"`);
    expect(body.updatedAt).toBe(stored?.updatedAt);
  });

  it("I0: a second GET leaves one document and answers the same tag", async () => {
    const admin = await signInPlatformAdmin(app, "op151-settings-stable");

    const first = await getSettings(settingsGet(admin.cookie));
    const second = await getSettings(settingsGet(admin.cookie));

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(await settingsCollection().countDocuments({})).toBe(1);
    expect(second.headers.get("etag")).toBe(first.headers.get("etag"));
  });
});

describe("I1/I2: the patch guards refuse the stored combined state and write nothing", () => {
  it("I1: PATCH gracePeriodDays 70 is 422 setting_out_of_range with min 1 max 60 and writes nothing", async () => {
    const admin = await signInPlatformAdmin(app, "op151-settings-range");
    const before = await seedSingleton();
    const etag = `"${String(Date.parse(before.updatedAt))}"`;

    const response = await patchSettings(
      requestSettingsPatch(
        admin,
        { reason: REASON, dunning: { gracePeriodDays: 70 } },
        { ifMatch: etag }
      )
    );

    expect(response.status).toBe(422);
    const body: unknown = await response.clone().json();
    expectContractResponse(response, body);
    expect(body).toMatchObject({
      error: {
        code: "setting_out_of_range",
        details: { key: "dunning.gracePeriodDays", min: 1, max: 60 },
      },
    });

    expect(await settingsCollection().findOne({ _id: "singleton" })).toEqual(before);
    expect(await app.db.collection(COLLECTIONS.auditLogs).countDocuments({})).toBe(0);
  });

  it("I2: PATCH gracePeriodDays 10 while reminderDays contains 11 is 422 and writes nothing", async () => {
    const admin = await signInPlatformAdmin(app, "op151-settings-schedule");
    const before = await seedSingleton();
    const etag = `"${String(Date.parse(before.updatedAt))}"`;

    // Each field is legal alone: 10 is inside 1–60 and the stored schedule is a
    // legal strictly-increasing list. Only the merged document is illegal.
    expect(before.dunning.reminderDays).toContain(11);
    expect(before.dunning.gracePeriodDays).toBe(PLATFORM_SETTINGS_DEFAULTS.dunning.gracePeriodDays);

    const response = await patchSettings(
      requestSettingsPatch(
        admin,
        { reason: REASON, dunning: { gracePeriodDays: 10 } },
        { ifMatch: etag }
      )
    );

    expect(response.status).toBe(422);
    const body: unknown = await response.clone().json();
    expectContractResponse(response, body);
    expect(JSON.stringify(body)).toContain("dunning.reminderDays");

    expect(await settingsCollection().findOne({ _id: "singleton" })).toEqual(before);
    expect(await app.db.collection(COLLECTIONS.auditLogs).countDocuments({})).toBe(0);
  });
});

describe("I3: If-Match guards the settings write", () => {
  it("I3: a stale If-Match is 412 etag_mismatch carrying the current ETag and writes nothing", async () => {
    const admin = await signInPlatformAdmin(app, "op151-settings-stale");
    const before = await seedSingleton();

    // Another operator commits first: the stored instant (and so the tag) moves.
    const concurrent = new Date(Date.parse(before.updatedAt) + 60_000).toISOString();
    await settingsCollection().updateOne(
      { _id: "singleton" },
      { $set: { updatedAt: concurrent, "dunning.gracePeriodDays": 21 } }
    );
    invalidatePlatformSettings();
    const currentETag = `"${String(Date.parse(concurrent))}"`;

    const response = await patchSettings(
      requestSettingsPatch(
        admin,
        { reason: REASON, dunning: { gracePeriodDays: PATCHED_GRACE_DAYS } },
        { ifMatch: `"${String(Date.parse(before.updatedAt))}"` }
      )
    );

    expect(response.status).toBe(412);
    const body: unknown = await response.clone().json();
    expectContractResponse(response, body);
    expect(body).toMatchObject({ error: { code: "etag_mismatch", details: { currentETag } } });

    expect(
      (await settingsCollection().findOne({ _id: "singleton" }))?.dunning.gracePeriodDays
    ).toBe(21);
    expect(await app.db.collection(COLLECTIONS.auditLogs).countDocuments({})).toBe(0);
  });

  it("I3: a PATCH without If-Match is 428 precondition_required naming the header", async () => {
    const admin = await signInPlatformAdmin(app, "op151-settings-no-ifmatch");
    const before = await seedSingleton();

    const response = await patchSettings(
      requestSettingsPatch(admin, {
        reason: REASON,
        dunning: { gracePeriodDays: PATCHED_GRACE_DAYS },
      })
    );

    expect(response.status).toBe(428);
    const body: unknown = await response.clone().json();
    expectContractResponse(response, body);
    expect(body).toMatchObject({
      error: { code: "precondition_required", details: { header: "If-Match" } },
    });

    expect(await settingsCollection().findOne({ _id: "singleton" })).toEqual(before);
  });
});

describe("I4: an accepted patch is stamped, audited and visible to the next read", () => {
  it("I4: the patched grace length is used by the grace computation on the next read", async () => {
    const admin = await signInPlatformAdmin(app, "op151-settings-grace");
    const before = await seedSingleton();
    const etag = `"${String(Date.parse(before.updatedAt))}"`;

    // Warm the read cache the way any consumer would, so the assertion below is
    // about the write invalidating it — not about a cache that was never filled.
    const warm = await getPlatformSettings({ db: app.db });
    expect(warm.dunning.gracePeriodDays).toBe(PLATFORM_SETTINGS_DEFAULTS.dunning.gracePeriodDays);

    const failedAt = new Date("2026-03-10T06:00:00.000Z");

    const response = await patchSettings(
      requestSettingsPatch(
        admin,
        { reason: REASON, dunning: { gracePeriodDays: PATCHED_GRACE_DAYS } },
        { ifMatch: etag }
      )
    );

    expect(response.status).toBe(200);
    const body = (await response.clone().json()) as SettingsBody;
    expectContractResponse(response, body);
    expect(body.dunning.gracePeriodDays).toBe(PATCHED_GRACE_DAYS);
    expect(body.dunning.reminderDays).toEqual(before.dunning.reminderDays);
    expect(body.updatedByUserId).toBe(admin.userId.toHexString());

    const stored = await settingsCollection().findOne({ _id: "singleton" });
    expect(response.headers.get("etag")).toBe(`"${String(Date.parse(String(stored?.updatedAt)))}"`);

    // No manual invalidation here: the write owes the cache drop.
    const next = await getPlatformSettings({ db: app.db });
    expect(next.dunning.gracePeriodDays).toBe(PATCHED_GRACE_DAYS);
    expect(computeGraceEndsAt(failedAt, next).getTime()).toBe(
      failedAt.getTime() + PATCHED_GRACE_DAYS * 24 * 60 * 60 * 1000
    );

    const audits = await app.db.collection(COLLECTIONS.auditLogs).find({}).toArray();
    expect(audits).toHaveLength(1);
    expect(audits.at(0)).toMatchObject({
      actor: { kind: "admin", id: admin.userId.toHexString() },
      action: "admin.settings.updated",
      reason: REASON,
      before: { "dunning.gracePeriodDays": PLATFORM_SETTINGS_DEFAULTS.dunning.gracePeriodDays },
      after: { "dunning.gracePeriodDays": PATCHED_GRACE_DAYS },
    });
  });

  it("I4: a PATCH without a reason is 422 reason_required and writes nothing", async () => {
    const admin = await signInPlatformAdmin(app, "op151-settings-noreason");
    const before = await seedSingleton();
    const etag = `"${String(Date.parse(before.updatedAt))}"`;

    const response = await patchSettings(
      requestSettingsPatch(
        admin,
        { dunning: { gracePeriodDays: PATCHED_GRACE_DAYS } },
        { ifMatch: etag }
      )
    );

    expect(response.status).toBe(422);
    const body: unknown = await response.clone().json();
    expectContractResponse(response, body);
    expect(body).toMatchObject({ error: { code: "reason_required" } });

    expect(await settingsCollection().findOne({ _id: "singleton" })).toEqual(before);
    expect(await app.db.collection(COLLECTIONS.auditLogs).countDocuments({})).toBe(0);
  });
});
