import { ObjectId } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { POST as executeDataRequest } from "@/app/api/v1/admin/data-requests/[id]/execute/route";
import { PATCH as patchDataRequest } from "@/app/api/v1/admin/data-requests/[id]/route";
import { GET as listDataRequests } from "@/app/api/v1/admin/data-requests/route";
import { GET as readOwnDataRequest } from "@/app/api/v1/me/data-requests/[id]/route";
import { COLLECTIONS } from "@/server/db/collections";
import { ensureIndexes } from "@/server/db/indexes";
import { invalidatePlatformSettings } from "@/server/settings/platform-settings";

import { makePlatformSettingsDocument } from "../factories/domain-event";
import {
  makeAttendeeProfileRow,
  makeConsentRow,
  makeDsrRequestRow,
  makeDsrScope,
  makeEventImageRow,
  makeFaceMatchRow,
  makeImageFaceRow,
  makeMediaAssetRow,
  makeNotificationRow,
  makeSelfieRow,
  type DsrScope,
} from "../factories/dsr-execution";
import {
  APP_ORIGIN,
  makeIdentity,
  startTestApp,
  type SignedInUser,
  type TestApp,
} from "../helpers/authed-app";
import { adminRequest, signInPlatformAdmin, type AdminCaller } from "../helpers/admin-session";
import { expectContractResponse } from "../helpers/contract-response";
import { MONGO_READY_HOOK_TIMEOUT_MS } from "../helpers/db";

/**
 * Integration / contract — the DSR queue and counted execution (OP-150,
 * contract §9.8 and §8.1, schema §20.3; ADR-1019).
 *
 * A data-subject request is the one promise a privacy officer has to prove: the
 * erasure happened, it happened once, it reached only the subject's own data,
 * and the export went to the subject alone. Contract §9.8 gives the operator
 * three calls — the queue read, the status patch and the execute — and §8.1
 * makes the result verifiable: `executionLog` is "what turns 'we deleted your
 * data' into evidence".
 *
 * ## Contract expected of the implementation
 *
 * - `GET /api/v1/admin/data-requests?status=&regulation=&slaDueBefore=&cursor=`
 *   (`admin`) → `200 { data, page }`, sorted by `slaDueAt` **ascending**, each
 *   row carrying `id` (never `_id`), `requestType`, `regulation`, `status` and
 *   `slaDueAt`.
 * - `PATCH /api/v1/admin/data-requests/{id}` (`admin`, `reason` allowed) →
 *   `200` on a legal transition, the row's `status` (and `rejectionReason`)
 *   stored, one `audit_logs` row naming the request. `rejected` without a
 *   non-blank `rejectionReason` → `422 validation_failed` with
 *   `details.fields[0].path === "rejectionReason"`; an illegal transition →
 *   `422 validation_failed` with `details.fields[0].code ===
 *   "invalid_status_transition"` (the create-event precedent); nothing is
 *   written on either refusal.
 * - `POST /api/v1/admin/data-requests/{id}/execute` (`admin`, `reason`
 *   **required** → `422 reason_required`) → `202` once the bounded sequence has
 *   run, appending one counted `{step, count, at}` entry per planned step.
 * - The subject's own `GET /api/v1/me/data-requests/{id}` serves the counted
 *   log (§8.1) and, for an access/portability execution, `export` with
 *   `{url, expiresAt, downloadsRemaining, bytes, format}` where `url` is an
 *   absolute link carrying `exp` and `sig`, `downloadsRemaining` is the
 *   contract's `3`, and `format` is `"json+media"`.
 * - Erasure emits `privacy.erasure.completed`; export emits
 *   `privacy.export.ready` (one outbox row each).
 *
 * ## Assumptions recorded in ADR-1019
 *
 * - **The 202 is answered after the steps are appended.** §9.8 says the call
 *   "runs the bounded purge/export" and "appends counted executionLog steps";
 *   resumability comes from the step markers (I2), not from deferring the work
 *   past the response. A deferred `after()` execution would make every count
 *   here unobservable.
 * - **The step vocabulary is the plan's** (U1): `faceMatches.deleted`,
 *   `selfies.deleted`, `attendeeEventProfiles.deleted`, `notifications.deleted`
 *   and `storageObjects.deleted`; the export's one step is `export.build`.
 * - **An attendee's selfie vectors are the whole biometric scope.** The
 *   organizer's `imageFaces` belong to the organizer's images (I5): deleting
 *   them would blind matching for every other attendee, so the plan never names
 *   them.
 * - **A shared storage object is retained at `refCount > 1`** (schema §16.1:
 *   "purge only when it reaches 0"), so a selfie asset another attendee's row
 *   also references survives with a decremented count.
 * - **The request is `in_progress` before `execute`.** The operator moves it
 *   through the ladder with `PATCH`; execute does not gate on the prior status
 *   (unpinned).
 * - **`consents` are evidence and are retained** (§6.2's withdrawal rule and
 *   §8.1's "retained as evidence per policy" in the GREEN note).
 */

/** The registered `dataSubjectRequests` collection (schema §20.3). */
const DATA_SUBJECT_REQUESTS = COLLECTIONS.dataSubjectRequests;

/** The platform-settings singleton (schema §20.4). */
const PLATFORM_SETTINGS = "platformSettings";

/** The organizer's vector-indexed faces (schema §17.3) — a literal, not in `COLLECTIONS`. */
const IMAGE_FACES = "imageFaces";

/** The outbox event an erasure completion emits (§8.1). */
const ERASURE_COMPLETED = "privacy.erasure.completed";

/** The outbox event an export announces (§8.1). */
const EXPORT_READY = "privacy.export.ready";

/** The reason every admitted admin mutation carries (§9.1). */
const REASON = "GDPR erasure request verified by the privacy officer.";

/** One counted execution step as the subject's read serves it (§8.1). */
interface ExecutionStep {
  readonly step: string;
  readonly count: number;
  readonly at: string;
}

/** The subject's view of one request (§8.1). */
interface RequestDetail {
  readonly id: string;
  readonly requestType: string;
  readonly status: string;
  readonly completedAt: string | null;
  readonly executionLog: readonly ExecutionStep[];
  readonly export: ExportLink | null;
}

/** The signed export link (§8.1). */
interface ExportLink {
  readonly url: string;
  readonly expiresAt: string;
  readonly downloadsRemaining: number;
  readonly bytes: number;
  readonly format: string;
}

/** One row of the operator's queue (§9.8). */
interface QueueRow {
  readonly id: string;
  readonly requestType: string;
  readonly regulation: string;
  readonly status: string;
  readonly slaDueAt: string;
}

/** The queue envelope (§0.8, as every admin list answers it). */
interface QueueBody {
  readonly data: readonly QueueRow[];
  readonly page: { readonly nextCursor: string | null; readonly hasMore: boolean };
}

/** The §0.6 failure envelope, as far as these cases read it. */
interface ErrorBody {
  readonly error: {
    readonly code: string;
    readonly details?: {
      readonly fields?: readonly { readonly path?: string; readonly code?: string }[];
    };
  };
}

let app: TestApp;
let admin: AdminCaller;
let subjectUser: SignedInUser;
let outsider: SignedInUser;

beforeAll(async () => {
  app = await startTestApp({ prefix: "op150-dsr" });
  await ensureIndexes(app.db);
  admin = await signInPlatformAdmin(app, "op150-admin");
  subjectUser = await app.signIn(makeIdentity("op150-subject"));
  outsider = await app.signIn(makeIdentity("op150-outsider"));
}, MONGO_READY_HOOK_TIMEOUT_MS);

afterAll(async () => {
  await app.cleanup();
});

beforeEach(async () => {
  for (const name of [
    DATA_SUBJECT_REQUESTS,
    COLLECTIONS.domainEvents,
    COLLECTIONS.auditLogs,
    COLLECTIONS.selfies,
    COLLECTIONS.faceMatches,
    COLLECTIONS.attendeeEventProfiles,
    COLLECTIONS.notifications,
    COLLECTIONS.mediaAssets,
    COLLECTIONS.eventImages,
    COLLECTIONS.consents,
    IMAGE_FACES,
    PLATFORM_SETTINGS,
  ]) {
    await app.db.collection(name).deleteMany({});
  }

  // `emitDomainEvent` derives `expireAt` from the singleton, and the SLA date
  // is read from it by the filing route; a case that inherited a cached
  // document would not see the seed.
  await app.db.collection(PLATFORM_SETTINGS).insertOne(makePlatformSettingsDocument());
  invalidatePlatformSettings();
});

/** Read a response body as JSON. */
async function bodyOf<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

/** Insert fixture rows into one collection. */
async function insertRows(name: string, rows: readonly Record<string, unknown>[]): Promise<void> {
  if (rows.length === 0) {
    return;
  }
  await app.db.collection(name).insertMany(rows.map((row) => ({ ...row })));
}

/** Build `count` rows with an index-aware factory. */
function times(
  count: number,
  build: (index: number) => Record<string, unknown>
): readonly Record<string, unknown>[] {
  return Array.from({ length: count }, (_entry, index) => build(index));
}

/** Count the rows of one collection matching a filter. */
async function countRows(name: string, filter: Record<string, unknown>): Promise<number> {
  return app.db.collection(name).countDocuments(filter);
}

/** Read one stored request row by id. */
async function storedRequest(requestId: ObjectId): Promise<Record<string, unknown> | null> {
  return app.db.collection(DATA_SUBJECT_REQUESTS).findOne({ _id: requestId });
}

/** The steps of a log, in order. */
function stepNames(log: readonly ExecutionStep[]): readonly string[] {
  return log.map((entry) => entry.step);
}

/** The log as `step -> count`, for an exact comparison. */
function countsByStep(log: readonly ExecutionStep[]): Record<string, number> {
  return Object.fromEntries(log.map((entry) => [entry.step, entry.count]));
}

/** One subject's fixture: two selfies (one shared asset), 40 matches, a profile, 3 notifications. */
interface UserErasureFixture {
  readonly scope: DsrScope;
  readonly requestId: ObjectId;
  readonly profileId: ObjectId;
  readonly selfieId: ObjectId;
  readonly soleAssetId: ObjectId;
  readonly sharedAssetId: ObjectId;
  readonly otherUserId: ObjectId;
  readonly otherProfileId: ObjectId;
}

/**
 * Seed a complete attendee erasure: the subject's biometric rows, their account
 * rows, one shared storage object, and a second attendee whose data must not
 * move.
 *
 * @returns The ids a case asserts against.
 */
async function seedUserErasure(
  options: {
    readonly status?: "in_progress" | "received";
    readonly requestType?: "erasure" | "access";
    readonly executionLog?: readonly { step: string; count: number; at: Date }[];
    readonly withMatches?: boolean;
  } = {}
): Promise<UserErasureFixture> {
  const scope = makeDsrScope();
  const profileId = new ObjectId();
  const selfieId = new ObjectId();
  const otherSelfieId = new ObjectId();
  const soleAssetId = new ObjectId();
  const sharedAssetId = new ObjectId();
  const otherUserId = new ObjectId();
  const otherProfileId = new ObjectId();
  const requestId = new ObjectId();

  const subject = { kind: "user", userId: subjectUser.userId } as const;
  const otherSubject = { kind: "user", userId: otherUserId } as const;

  await insertRows(COLLECTIONS.attendeeEventProfiles, [
    makeAttendeeProfileRow({ scope, subject, profileId }),
    makeAttendeeProfileRow({ scope, subject: otherSubject, profileId: otherProfileId }),
  ]);

  await insertRows(COLLECTIONS.selfies, [
    makeSelfieRow({ scope, subject, profileId, assetId: soleAssetId, selfieId }),
    makeSelfieRow({ scope, subject, profileId, assetId: sharedAssetId }),
    makeSelfieRow({
      scope,
      subject: otherSubject,
      profileId: otherProfileId,
      assetId: sharedAssetId,
      selfieId: otherSelfieId,
    }),
  ]);

  if (options.withMatches !== false) {
    await insertRows(COLLECTIONS.faceMatches, [
      ...times(40, (index) =>
        makeFaceMatchRow({ scope, subject, profileId, selfieId, faceIndex: index })
      ),
      ...times(5, (index) =>
        makeFaceMatchRow({
          scope,
          subject: otherSubject,
          profileId: otherProfileId,
          selfieId: otherSelfieId,
          faceIndex: index,
        })
      ),
    ]);
  }

  await insertRows(COLLECTIONS.notifications, [
    ...times(3, () =>
      makeNotificationRow({ userId: subjectUser.userId, tenantKey: scope.tenantKey })
    ),
    makeNotificationRow({ userId: otherUserId, tenantKey: scope.tenantKey }),
  ]);

  await insertRows(COLLECTIONS.mediaAssets, [
    makeMediaAssetRow({ scope, assetId: soleAssetId, refCount: 1 }),
    makeMediaAssetRow({ scope, assetId: sharedAssetId, refCount: 2 }),
  ]);

  await insertRows(COLLECTIONS.consents, [makeConsentRow({ userId: subjectUser.userId })]);

  await insertRows(DATA_SUBJECT_REQUESTS, [
    makeDsrRequestRow({
      scope,
      subject,
      requestId,
      requestType: options.requestType ?? "erasure",
      status: options.status ?? "in_progress",
      ...(options.executionLog === undefined ? {} : { executionLog: options.executionLog }),
    }),
  ]);

  return {
    scope,
    requestId,
    profileId,
    selfieId,
    soleAssetId,
    sharedAssetId,
    otherUserId,
    otherProfileId,
  };
}

/**
 * Seed an anonymous attendee's erasure inside an organizer's event, with
 * organizer content that must survive.
 *
 * @returns The request id and the organizer rows' ids.
 */
async function seedAnonymousErasure(): Promise<{
  readonly requestId: ObjectId;
  readonly selfieId: ObjectId;
  readonly eventImageIds: readonly ObjectId[];
  readonly imageFaceIds: readonly ObjectId[];
}> {
  const scope = makeDsrScope();
  const sessionId = `op150-anon-${new ObjectId().toHexString()}`;
  const subject = { kind: "anonymous", attendeeSessionId: sessionId } as const;
  const profileId = new ObjectId();
  const selfieId = new ObjectId();
  const requestId = new ObjectId();
  const assetId = new ObjectId();

  await insertRows(COLLECTIONS.attendeeEventProfiles, [
    makeAttendeeProfileRow({ scope, subject, profileId }),
  ]);
  await insertRows(COLLECTIONS.selfies, [
    makeSelfieRow({ scope, subject, profileId, assetId, selfieId }),
  ]);
  await insertRows(COLLECTIONS.faceMatches, [
    makeFaceMatchRow({ scope, subject, profileId, selfieId, faceIndex: 0 }),
  ]);
  await insertRows(COLLECTIONS.mediaAssets, [makeMediaAssetRow({ scope, assetId, refCount: 1 })]);

  const eventImages = times(2, () => makeEventImageRow({ scope, assetId: new ObjectId() }));
  await insertRows(COLLECTIONS.eventImages, eventImages);
  const imageFaces = times(2, (index) =>
    makeImageFaceRow({ scope, imageId: new ObjectId(), faceIndex: index })
  );
  await insertRows(IMAGE_FACES, imageFaces);

  await insertRows(DATA_SUBJECT_REQUESTS, [
    makeDsrRequestRow({ scope, subject, requestId, status: "in_progress" }),
  ]);

  return {
    requestId,
    selfieId,
    eventImageIds: eventImages.map((row) => row._id as ObjectId),
    imageFaceIds: imageFaces.map((row) => row._id as ObjectId),
  };
}

/** Execute one request as the platform admin. */
function executeRequest(requestId: ObjectId, reason: string = REASON): Promise<Response> {
  return executeDataRequest(
    adminRequest(`/api/v1/admin/data-requests/${requestId.toHexString()}/execute`, {
      method: "POST",
      cookie: admin.cookie,
      body: { reason },
    })
  );
}

/** Patch one request as the platform admin. */
function patchRequest(requestId: ObjectId, body: unknown): Promise<Response> {
  return patchDataRequest(
    adminRequest(`/api/v1/admin/data-requests/${requestId.toHexString()}`, {
      method: "PATCH",
      cookie: admin.cookie,
      body,
    })
  );
}

/** Read one request as its own data subject. */
async function readAsSubject(requestId: ObjectId): Promise<RequestDetail> {
  const response = await readOwnDataRequest(
    new Request(new URL(`/api/v1/me/data-requests/${requestId.toHexString()}`, APP_ORIGIN), {
      headers: { cookie: subjectUser.cookie },
    })
  );
  expect(response.status).toBe(200);
  return bodyOf<RequestDetail>(response);
}

describe("I1: the erasure of an attendee with 2 selfies and 40 matches", () => {
  it("I1: answers 202 and records one counted step per planned step, in plan order", async () => {
    const fixture = await seedUserErasure();

    const response = await executeRequest(fixture.requestId);

    expect(response.status).toBe(202);
    expectContractResponse(response, undefined);

    const detail = await readAsSubject(fixture.requestId);
    expect(stepNames(detail.executionLog)).toEqual([
      "faceMatches.deleted",
      "selfies.deleted",
      "attendeeEventProfiles.deleted",
      "notifications.deleted",
      "storageObjects.deleted",
    ]);
    for (const entry of detail.executionLog) {
      expect(Number.isInteger(entry.count)).toBe(true);
      expect(entry.count).toBeGreaterThanOrEqual(0);
      expect(Number.isNaN(Date.parse(entry.at))).toBe(false);
    }
  });

  it("I1: counts exactly the documents it removed, and nothing goes uncounted", async () => {
    const fixture = await seedUserErasure();

    await executeRequest(fixture.requestId);

    const detail = await readAsSubject(fixture.requestId);
    expect(countsByStep(detail.executionLog)).toEqual({
      "faceMatches.deleted": 40,
      "selfies.deleted": 2,
      "attendeeEventProfiles.deleted": 1,
      "notifications.deleted": 3,
      "storageObjects.deleted": 1,
    });
    expect(detail.executionLog.reduce((total, entry) => total + entry.count, 0)).toBe(47);
  });

  it("I1: leaves zero documents belonging to the erased subject", async () => {
    const fixture = await seedUserErasure();

    await executeRequest(fixture.requestId);

    const subject = { "subject.kind": "user", "subject.userId": subjectUser.userId };
    expect(await countRows(COLLECTIONS.faceMatches, subject)).toBe(0);
    expect(await countRows(COLLECTIONS.selfies, subject)).toBe(0);
    expect(await countRows(COLLECTIONS.attendeeEventProfiles, subject)).toBe(0);
    expect(await countRows(COLLECTIONS.notifications, { userId: subjectUser.userId })).toBe(0);
    expect(await countRows(COLLECTIONS.mediaAssets, { _id: fixture.soleAssetId })).toBe(0);
  });

  it("I1: retains the consent record as the evidence that permission existed", async () => {
    const fixture = await seedUserErasure();

    await executeRequest(fixture.requestId);

    expect(await countRows(COLLECTIONS.consents, { userId: subjectUser.userId })).toBe(1);
    const detail = await readAsSubject(fixture.requestId);
    expect(stepNames(detail.executionLog)).not.toContain("consents.deleted");
  });

  it("I1: leaves another attendee's rows untouched", async () => {
    const fixture = await seedUserErasure();

    await executeRequest(fixture.requestId);

    const other = { "subject.kind": "user", "subject.userId": fixture.otherUserId };
    expect(await countRows(COLLECTIONS.faceMatches, other)).toBe(5);
    expect(await countRows(COLLECTIONS.selfies, other)).toBe(1);
    expect(await countRows(COLLECTIONS.attendeeEventProfiles, other)).toBe(1);
    expect(await countRows(COLLECTIONS.notifications, { userId: fixture.otherUserId })).toBe(1);
  });

  it("I1: keeps a shared storage object and decrements its reference count", async () => {
    const fixture = await seedUserErasure();

    await executeRequest(fixture.requestId);

    const shared = await app.db
      .collection(COLLECTIONS.mediaAssets)
      .findOne({ _id: fixture.sharedAssetId });
    expect(shared).not.toBeNull();
    expect(shared?.refCount).toBe(1);
  });

  it("I1: completes the request and emits privacy.erasure.completed once", async () => {
    const fixture = await seedUserErasure();

    await executeRequest(fixture.requestId);

    const stored = await storedRequest(fixture.requestId);
    expect(stored?.status).toBe("completed");
    expect(stored?.completedAt).toBeInstanceOf(Date);

    const events = await app.db
      .collection(COLLECTIONS.domainEvents)
      .find({ eventKey: ERASURE_COMPLETED })
      .toArray();
    expect(events).toHaveLength(1);
    expect(events.at(0)?.subjectRef).toEqual({
      kind: "user",
      id: subjectUser.userId.toHexString(),
    });
  });

  it("I1: writes exactly one audit row naming the request", async () => {
    const fixture = await seedUserErasure();

    await executeRequest(fixture.requestId);

    const audits = await app.db
      .collection(COLLECTIONS.auditLogs)
      .find({ "target.id": fixture.requestId.toHexString() })
      .toArray();
    expect(audits).toHaveLength(1);
    expect(audits.at(0)?.actor).toMatchObject({ kind: "admin", id: admin.userId.toHexString() });
  });
});

describe("I2: an interrupted execution resumes without double counting", () => {
  it("I2: re-running a step that already has a marker does not count it again", async () => {
    const crashedAt = new Date("2026-12-02T08:00:00.000Z");
    const fixture = await seedUserErasure({
      withMatches: false,
      executionLog: [{ step: "faceMatches.deleted", count: 40, at: crashedAt }],
    });

    const response = await executeRequest(fixture.requestId);

    expect(response.status).toBe(202);
    const detail = await readAsSubject(fixture.requestId);
    const matchSteps = detail.executionLog.filter((entry) => entry.step === "faceMatches.deleted");
    expect(matchSteps).toHaveLength(1);
    expect(matchSteps.at(0)?.count).toBe(40);
  });

  it("I2: finishes every step the crash left undone and completes the request", async () => {
    const crashedAt = new Date("2026-12-02T08:00:00.000Z");
    const fixture = await seedUserErasure({
      withMatches: false,
      executionLog: [{ step: "faceMatches.deleted", count: 40, at: crashedAt }],
    });

    await executeRequest(fixture.requestId);

    const detail = await readAsSubject(fixture.requestId);
    expect(countsByStep(detail.executionLog)).toEqual({
      "faceMatches.deleted": 40,
      "selfies.deleted": 2,
      "attendeeEventProfiles.deleted": 1,
      "notifications.deleted": 3,
      "storageObjects.deleted": 1,
    });
    expect(detail.status).toBe("completed");
    expect(await countRows(COLLECTIONS.selfies, { profileId: fixture.profileId })).toBe(0);
  });
});

describe("I3: an access export produces a signed URL with capped downloads", () => {
  it("I3: stores one export asset and completes the request", async () => {
    const fixture = await seedUserErasure({ requestType: "access" });

    const response = await executeRequest(fixture.requestId);

    expect(response.status).toBe(202);
    const stored = await storedRequest(fixture.requestId);
    expect(stored?.status).toBe("completed");
    const exportAssetId = stored?.exportAssetId;
    expect(exportAssetId).toBeInstanceOf(ObjectId);

    const asset = await app.db
      .collection(COLLECTIONS.mediaAssets)
      .findOne({ _id: exportAssetId as ObjectId });
    expect(asset).not.toBeNull();
    expect(asset?.kind).toBe("export");
    expect((asset?.storage as { readonly bytes?: number } | undefined)?.bytes).toBeGreaterThan(0);
  });

  it("I3: serves the subject a signed link with downloadsRemaining", async () => {
    const fixture = await seedUserErasure({ requestType: "access" });

    await executeRequest(fixture.requestId);
    const detail = await readAsSubject(fixture.requestId);

    expect(detail.export).not.toBeNull();
    const link = detail.export;
    if (link === null) {
      throw new Error("expected the access execution to serve an export link");
    }
    const url = new URL(link.url);
    expect(url.protocol).toBe("http:");
    expect(url.searchParams.get("exp")).not.toBeNull();
    expect(url.searchParams.get("sig")).not.toBeNull();
    expect(Number.isNaN(Date.parse(link.expiresAt))).toBe(false);
    expect(Date.parse(link.expiresAt)).toBeGreaterThan(Date.now());
    expect(link.downloadsRemaining).toBe(3);
    expect(link.bytes).toBeGreaterThan(0);
    expect(link.format).toBe("json+media");
  });

  it("I3: an export deletes nothing of the subject's", async () => {
    const fixture = await seedUserErasure({ requestType: "access" });

    await executeRequest(fixture.requestId);

    const subject = { "subject.kind": "user", "subject.userId": subjectUser.userId };
    expect(await countRows(COLLECTIONS.selfies, subject)).toBe(2);
    expect(await countRows(COLLECTIONS.faceMatches, subject)).toBe(40);
    expect(await countRows(COLLECTIONS.attendeeEventProfiles, subject)).toBe(1);
  });

  it("I3: emits privacy.export.ready once for the subject", async () => {
    const fixture = await seedUserErasure({ requestType: "access" });

    await executeRequest(fixture.requestId);

    const events = await app.db
      .collection(COLLECTIONS.domainEvents)
      .find({ eventKey: EXPORT_READY })
      .toArray();
    expect(events).toHaveLength(1);
    expect(events.at(0)?.subjectRef).toEqual({
      kind: "user",
      id: subjectUser.userId.toHexString(),
    });
  });
});

describe("I4: the status patch and its rejection-reason guard", () => {
  /** Seed one request in a chosen state. */
  async function seedRequest(status: "received" | "in_progress" | "completed"): Promise<ObjectId> {
    const scope = makeDsrScope();
    const requestId = new ObjectId();
    await insertRows(DATA_SUBJECT_REQUESTS, [
      makeDsrRequestRow({
        scope,
        subject: { kind: "user", userId: subjectUser.userId },
        requestId,
        status,
      }),
    ]);
    return requestId;
  }

  it("I4: refuses rejected without a rejectionReason with 422 and writes nothing", async () => {
    const requestId = await seedRequest("received");

    const response = await patchRequest(requestId, { status: "rejected", reason: REASON });

    expect(response.status).toBe(422);
    const body = await bodyOf<ErrorBody>(response);
    expectContractResponse(response, body);
    expect(body.error.code).toBe("validation_failed");
    expect(body.error.details?.fields?.at(0)?.path).toBe("rejectionReason");

    const stored = await storedRequest(requestId);
    expect(stored?.status).toBe("received");
    expect(stored?.rejectionReason).toBeNull();
    expect(await app.db.collection(COLLECTIONS.auditLogs).find({}).toArray()).toHaveLength(0);
  });

  it("I4: accepts rejected with a rejectionReason and records it", async () => {
    const requestId = await seedRequest("received");

    const response = await patchRequest(requestId, {
      status: "rejected",
      rejectionReason: "A duplicate of a request already completed.",
      reason: REASON,
    });

    expect(response.status).toBe(200);
    const stored = await storedRequest(requestId);
    expect(stored?.status).toBe("rejected");
    expect(stored?.rejectionReason).toBe("A duplicate of a request already completed.");
    const audits = await app.db
      .collection(COLLECTIONS.auditLogs)
      .find({ "target.id": requestId.toHexString() })
      .toArray();
    expect(audits).toHaveLength(1);
  });

  it("I4: refuses a status that skips the ladder with 422 invalid_status_transition", async () => {
    const requestId = await seedRequest("received");

    const response = await patchRequest(requestId, { status: "completed", reason: REASON });

    expect(response.status).toBe(422);
    const body = await bodyOf<ErrorBody>(response);
    expect(body.error.code).toBe("validation_failed");
    expect(body.error.details?.fields?.at(0)?.code).toBe("invalid_status_transition");

    const stored = await storedRequest(requestId);
    expect(stored?.status).toBe("received");
  });

  it("I4: refuses an unknown status value with 422", async () => {
    const requestId = await seedRequest("received");

    const response = await patchRequest(requestId, { status: "cancelled", reason: REASON });

    expect(response.status).toBe(422);
    expectContractResponse(response, await bodyOf<ErrorBody>(response));
    const stored = await storedRequest(requestId);
    expect(stored?.status).toBe("received");
  });

  it("I4: answers 401 authentication_required when no session cookie is presented", async () => {
    const requestId = await seedRequest("received");

    const response = await patchDataRequest(
      adminRequest(`/api/v1/admin/data-requests/${requestId.toHexString()}`, {
        method: "PATCH",
        body: { status: "verifying", reason: REASON },
      })
    );

    expect(response.status).toBe(401);
    const body = await bodyOf<ErrorBody>(response);
    expect(body.error.code).toBe("authentication_required");
    expect((await storedRequest(requestId))?.status).toBe("received");
  });

  it("I4: answers 403 forbidden for a signed-in user who is not an admin", async () => {
    const requestId = await seedRequest("received");

    const response = await patchDataRequest(
      adminRequest(`/api/v1/admin/data-requests/${requestId.toHexString()}`, {
        method: "PATCH",
        cookie: outsider.cookie,
        body: { status: "verifying", reason: REASON },
      })
    );

    expect(response.status).toBe(403);
    const body = await bodyOf<ErrorBody>(response);
    expect(body.error.code).toBe("forbidden");
    expect((await storedRequest(requestId))?.status).toBe("received");
  });
});

describe("I5: an attendee's DSR never deletes organizer content", () => {
  it("I5: the erasure of an anonymous attendee leaves eventImages and imageFaces intact", async () => {
    const fixture = await seedAnonymousErasure();

    const response = await executeRequest(fixture.requestId);

    expect(response.status).toBe(202);
    expect(await countRows(COLLECTIONS.selfies, { _id: fixture.selfieId })).toBe(0);
    expect(await countRows(COLLECTIONS.eventImages, {})).toBe(2);
    expect(await countRows(IMAGE_FACES, {})).toBe(2);
  });

  it("I5: the organizer's rows keep their exact ids and stay readable", async () => {
    const fixture = await seedAnonymousErasure();

    await executeRequest(fixture.requestId);

    const images = await app.db.collection(COLLECTIONS.eventImages).find({}).toArray();
    expect(images.map((row) => String(row._id)).sort()).toEqual(
      fixture.eventImageIds.map((id) => id.toHexString()).sort()
    );
    const faces = await app.db.collection(IMAGE_FACES).find({}).toArray();
    expect(faces.map((row) => String(row._id)).sort()).toEqual(
      fixture.imageFaceIds.map((id) => id.toHexString()).sort()
    );
  });

  it("I5: an anonymous attendee's plan has no notification step and no notification row is touched", async () => {
    const fixture = await seedAnonymousErasure();
    await insertRows(COLLECTIONS.notifications, [
      makeNotificationRow({ userId: new ObjectId(), tenantKey: "organizer-tenant" }),
    ]);

    await executeRequest(fixture.requestId);

    const stored = await storedRequest(fixture.requestId);
    const log = stored?.executionLog as readonly { readonly step: string }[];
    expect(log.map((entry) => entry.step)).toEqual([
      "faceMatches.deleted",
      "selfies.deleted",
      "attendeeEventProfiles.deleted",
      "storageObjects.deleted",
    ]);
    expect(await countRows(COLLECTIONS.notifications, {})).toBe(1);
  });
});

describe("I0: the operator's queue", () => {
  /** Seed one request with a chosen due date, status and regulation. */
  async function seedQueueRow(input: {
    readonly slaDueAt: string;
    readonly status: "received" | "verifying" | "completed";
    readonly regulation: "gdpr" | "dpdpa";
  }): Promise<ObjectId> {
    const scope = makeDsrScope();
    const requestId = new ObjectId();
    await insertRows(DATA_SUBJECT_REQUESTS, [
      makeDsrRequestRow({
        scope,
        subject: { kind: "user", userId: subjectUser.userId },
        requestId,
        status: input.status,
        regulation: input.regulation,
        slaDueAt: new Date(input.slaDueAt),
      }),
    ]);
    return requestId;
  }

  /** Four rows whose due dates, statuses and regulations all differ. */
  async function seedQueue(): Promise<{
    readonly receivedGdpr: ObjectId;
    readonly verifyingGdpr: ObjectId;
    readonly receivedDpdpa: ObjectId;
    readonly completedGdpr: ObjectId;
  }> {
    return {
      receivedGdpr: await seedQueueRow({
        slaDueAt: "2026-01-10T00:00:00.000Z",
        status: "received",
        regulation: "gdpr",
      }),
      verifyingGdpr: await seedQueueRow({
        slaDueAt: "2026-01-05T00:00:00.000Z",
        status: "verifying",
        regulation: "gdpr",
      }),
      receivedDpdpa: await seedQueueRow({
        slaDueAt: "2026-01-20T00:00:00.000Z",
        status: "received",
        regulation: "dpdpa",
      }),
      completedGdpr: await seedQueueRow({
        slaDueAt: "2026-01-01T00:00:00.000Z",
        status: "completed",
        regulation: "gdpr",
      }),
    };
  }

  /** Read the queue with an optional query string. */
  async function readQueue(query = ""): Promise<QueueBody> {
    const response = await listDataRequests(
      adminRequest(`/api/v1/admin/data-requests${query}`, {
        method: "GET",
        cookie: admin.cookie,
      })
    );
    expect(response.status).toBe(200);
    const body = await bodyOf<QueueBody>(response);
    expectContractResponse(response, body);
    return body;
  }

  it("I0: sorts the queue by slaDueAt ascending", async () => {
    const ids = await seedQueue();

    const body = await readQueue();

    expect(body.data.map((row) => row.id)).toEqual([
      ids.completedGdpr.toHexString(),
      ids.verifyingGdpr.toHexString(),
      ids.receivedGdpr.toHexString(),
      ids.receivedDpdpa.toHexString(),
    ]);
  });

  it("I0: filters by status", async () => {
    const ids = await seedQueue();

    const body = await readQueue("?status=received");

    expect(body.data.map((row) => row.id)).toEqual([
      ids.receivedGdpr.toHexString(),
      ids.receivedDpdpa.toHexString(),
    ]);
  });

  it("I0: filters by regulation", async () => {
    const ids = await seedQueue();

    const body = await readQueue("?regulation=gdpr");

    expect(body.data.map((row) => row.id)).toEqual([
      ids.completedGdpr.toHexString(),
      ids.verifyingGdpr.toHexString(),
      ids.receivedGdpr.toHexString(),
    ]);
  });

  it("I0: filters by slaDueBefore", async () => {
    const ids = await seedQueue();

    const body = await readQueue("?slaDueBefore=2026-01-06T00:00:00.000Z");

    expect(body.data.map((row) => row.id)).toEqual([
      ids.completedGdpr.toHexString(),
      ids.verifyingGdpr.toHexString(),
    ]);
  });

  it("I0: answers 401 authentication_required when no session cookie is presented", async () => {
    const response = await listDataRequests(
      adminRequest("/api/v1/admin/data-requests", { method: "GET" })
    );

    expect(response.status).toBe(401);
    expect((await bodyOf<ErrorBody>(response)).error.code).toBe("authentication_required");
  });

  it("I0: answers 403 forbidden for a signed-in user who is not an admin", async () => {
    const response = await listDataRequests(
      adminRequest("/api/v1/admin/data-requests", { method: "GET", cookie: outsider.cookie })
    );

    expect(response.status).toBe(403);
    expect((await bodyOf<ErrorBody>(response)).error.code).toBe("forbidden");
  });
});

describe("I4b: the execute call's reason gate and admin label", () => {
  it("I4b: refuses an execute with no reason with 422 reason_required and deletes nothing", async () => {
    const fixture = await seedUserErasure();

    const response = await executeDataRequest(
      adminRequest(`/api/v1/admin/data-requests/${fixture.requestId.toHexString()}/execute`, {
        method: "POST",
        cookie: admin.cookie,
        body: {},
      })
    );

    expect(response.status).toBe(422);
    const body = await bodyOf<ErrorBody>(response);
    expect(body.error.code).toBe("reason_required");
    expect(await countRows(COLLECTIONS.selfies, { profileId: fixture.profileId })).toBe(2);
  });

  it("I4b: answers 401 authentication_required when no session cookie is presented", async () => {
    const fixture = await seedUserErasure();

    const response = await executeDataRequest(
      adminRequest(`/api/v1/admin/data-requests/${fixture.requestId.toHexString()}/execute`, {
        method: "POST",
        body: { reason: REASON },
      })
    );

    expect(response.status).toBe(401);
    expect((await bodyOf<ErrorBody>(response)).error.code).toBe("authentication_required");
  });

  it("I4b: answers 403 forbidden for a signed-in user who is not an admin", async () => {
    const fixture = await seedUserErasure();

    const response = await executeDataRequest(
      adminRequest(`/api/v1/admin/data-requests/${fixture.requestId.toHexString()}/execute`, {
        method: "POST",
        cookie: outsider.cookie,
        body: { reason: REASON },
      })
    );

    expect(response.status).toBe(403);
    expect((await bodyOf<ErrorBody>(response)).error.code).toBe("forbidden");
  });
});
