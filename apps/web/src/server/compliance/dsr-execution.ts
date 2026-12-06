import type { ClientSession, Db, Document } from "mongodb";
import { ObjectId } from "mongodb";

import { COLLECTIONS } from "@/server/db/collections";
import { emitDomainEvent, findDomainEventByDedupeKey } from "@/server/domain/domain-events";
import { getObjectStorage } from "@/server/storage/get-object-storage";
import { platformRepo } from "@/server/repos";
import { systemClock } from "@/server/runtime/clock";
import { hmacSha256Base64Url, sha256Hex } from "@/server/runtime/crypto";

import type { DsrRequestType } from "./data-request";

/**
 * The counted execution of a data-subject request (OP-150, contract §9.8/§8.1,
 * schema §20.3; ADR-1019).
 *
 * Two decisions need no database and live here as pure functions:
 *
 *   - {@link buildStepPlan} — which steps run, in which order, per request type
 *     and subject kind;
 *   - {@link validateStatusTransition} — whether a status change is legal.
 *
 * {@link executeDataRequest} applies the plan to the request's own rows. Every
 * step appends `{step, count, at}` to `executionLog`, and a step whose marker is
 * already present is skipped, so an interrupted run resumes without double
 * counting (ADR-1019 §D5).
 */

/** The stored statuses of a request (schema §20.3). */
export type DsrStatus = "received" | "verifying" | "in_progress" | "completed" | "rejected";

/** The statuses a request may move to. */
export const DSR_STATUSES: readonly DsrStatus[] = [
  "received",
  "verifying",
  "in_progress",
  "completed",
  "rejected",
];

/** One planned step: the `executionLog` key and the collection it deletes from. */
export interface DsrStep {
  readonly step: string;
  readonly collection: string | null;
}

/** The erasure plan, in the order the executor must run it. */
const ERASURE_STEPS: readonly DsrStep[] = [
  { step: "faceMatches.deleted", collection: COLLECTIONS.faceMatches },
  { step: "selfies.deleted", collection: COLLECTIONS.selfies },
  { step: "attendeeEventProfiles.deleted", collection: COLLECTIONS.attendeeEventProfiles },
  { step: "notifications.deleted", collection: COLLECTIONS.notifications },
  { step: "storageObjects.deleted", collection: COLLECTIONS.mediaAssets },
];

/** The one step an access/portability request runs; it deletes nothing. */
const EXPORT_STEPS: readonly DsrStep[] = [{ step: "export.build", collection: null }];

/**
 * Build the ordered step plan for one request.
 *
 * `notifications` is a user-only step: an anonymous attendee session owns no
 * notification row. A request type this lane does not execute plans nothing.
 *
 * @param input - The request type and the subject kind.
 * @returns The ordered plan.
 */
export function buildStepPlan(input: {
  readonly requestType: DsrRequestType;
  readonly subject: { readonly kind: string };
}): readonly DsrStep[] {
  if (input.requestType === "access" || input.requestType === "portability") {
    return EXPORT_STEPS;
  }
  if (input.requestType !== "erasure") {
    return [];
  }
  return input.subject.kind === "user"
    ? ERASURE_STEPS
    : ERASURE_STEPS.filter((entry) => entry.step !== "notifications.deleted");
}

/** The verdict of {@link validateStatusTransition}. */
export type StatusTransitionVerdict =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly reason: "invalid_transition" | "rejection_reason_required";
    };

/** The forward ladder, `from -> to` (schema §20.3). */
const FORWARD_EDGES: Readonly<Record<string, string>> = {
  received: "verifying",
  verifying: "in_progress",
  in_progress: "completed",
};

/** The statuses a request may still be rejected from. */
const OPEN_STATUSES: ReadonlySet<string> = new Set(["received", "verifying", "in_progress"]);

/**
 * Decide whether one status change is legal.
 *
 * @param input - The stored status, the requested status and the rejection reason.
 * @returns `{allowed: true}`, or the refusal naming its cause.
 */
export function validateStatusTransition(input: {
  readonly from: DsrStatus;
  readonly to: DsrStatus;
  readonly rejectionReason?: string | null;
}): StatusTransitionVerdict {
  if (input.to === "rejected") {
    if (!OPEN_STATUSES.has(input.from)) {
      return { allowed: false, reason: "invalid_transition" };
    }
    const reason = typeof input.rejectionReason === "string" ? input.rejectionReason.trim() : "";
    return reason.length === 0
      ? { allowed: false, reason: "rejection_reason_required" }
      : { allowed: true };
  }
  return FORWARD_EDGES[input.from] === input.to
    ? { allowed: true }
    : { allowed: false, reason: "invalid_transition" };
}

/** The downloads the contract caps an export at (§8.1). */
export const EXPORT_DOWNLOADS_REMAINING = 3;

/** The export format (§8.1). */
export const EXPORT_FORMAT = "json+media";

/** The export link lifetime, in seconds. */
const EXPORT_TTL_SECONDS = 15 * 60;

/** A subject ref as `dataSubjectRequests.subject` stores it (schema §20.3). */
export interface StoredDsrSubject {
  readonly kind: string;
  readonly userId?: ObjectId;
  readonly attendeeSessionId?: string;
}

/** The stored request row the executor reads. */
export interface ExecutableDsrRequest extends Document {
  readonly _id: ObjectId;
  readonly requestType: string;
  readonly subject: StoredDsrSubject;
  readonly scope: { readonly tenantIds?: readonly ObjectId[] } | undefined;
  readonly executionLog:
    readonly { readonly step: string; readonly count: number; readonly at: Date }[] | undefined;
}

/** One counted step as it is stored and served. */
export interface ExecutedStep {
  readonly step: string;
  readonly count: number;
  readonly at: Date;
}

/**
 * The filter naming one subject's own rows.
 *
 * @param subject - The request's stored subject.
 * @returns The `subject.*` equality filter.
 */
function subjectFilter(subject: StoredDsrSubject): Record<string, unknown> {
  return subject.kind === "user"
    ? { "subject.kind": "user", "subject.userId": subject.userId }
    : { "subject.kind": "anonymous", "subject.attendeeSessionId": subject.attendeeSessionId };
}

/** The outbox `subjectRef` id a request's subject is announced under. */
function subjectRefId(subject: StoredDsrSubject): string {
  return subject.kind === "user" ? String(subject.userId) : (subject.attendeeSessionId ?? "");
}

/**
 * Sign the subject's export link (§8.1).
 *
 * The signature is the shipped media scheme (`GET`, the path, the expiry)
 * keyed with the internal API secret, so the download endpoint that redeems it
 * can verify it without a new secret.
 *
 * @param input - The request id, the app base URL, the secret and the byte count.
 * @returns The signed link.
 */
export function signExportLink(input: {
  readonly requestId: string;
  readonly baseUrl: string;
  readonly secret: string;
  readonly bytes: number;
  readonly now: Date;
}): { url: string; expiresAt: string; downloadsRemaining: number; bytes: number; format: string } {
  const path = `/api/v1/me/data-requests/${input.requestId}/export`;
  const exp = Math.floor(input.now.getTime() / 1000) + EXPORT_TTL_SECONDS;
  const sig = hmacSha256Base64Url(input.secret, `GET\n${path}\n${String(exp)}`);
  return {
    url: `${input.baseUrl}${path}?exp=${String(exp)}&sig=${sig}`,
    expiresAt: new Date(exp * 1000).toISOString(),
    downloadsRemaining: EXPORT_DOWNLOADS_REMAINING,
    bytes: input.bytes,
    format: EXPORT_FORMAT,
  };
}

/** The seam {@link executeDataRequest} reads and writes through. */
export interface ExecuteDsrInput {
  readonly db: Db;
  readonly session: ClientSession;
  readonly request: ExecutableDsrRequest;
  /** The acting admin, named on the emitted event. */
  readonly actorId: string;
}

/** What one execution appended. */
export interface ExecuteDsrResult {
  readonly steps: readonly ExecutedStep[];
}

/**
 * Run the plan for one request, appending a counted marker per step.
 *
 * Deletes are scoped by the request's own subject refs, so an attendee's
 * erasure can never reach another attendee's rows — nor the organizer's
 * `event_images`/`imageFaces`, which the plan never names. A shared storage
 * object survives at `refCount > 1` with its count decremented (schema §16.1).
 * `consents` are evidence and are retained.
 *
 * @param input - The database, the transaction, the stored row and the actor.
 * @returns The appended steps and the export's byte count.
 */
export async function executeDataRequest(input: ExecuteDsrInput): Promise<ExecuteDsrResult> {
  const { db, session, request, actorId } = input;
  const now = systemClock.now();
  const repo = platformRepo(db);
  const requests = repo.collection(COLLECTIONS.dataSubjectRequests);
  const plan = buildStepPlan({
    requestType: request.requestType as DsrRequestType,
    subject: request.subject,
  });
  const marked = new Set((request.executionLog ?? []).map((entry) => entry.step));
  const filter = subjectFilter(request.subject);

  // The storage step needs the subject's asset references, and the selfie rows
  // that hold them are deleted by an earlier step, so they are read first.
  const selfies = await repo.collection(COLLECTIONS.selfies).find(filter, { session }).toArray();
  const assetRefs = new Map<string, number>();
  for (const selfie of selfies) {
    const assetId = String(selfie.assetId);
    assetRefs.set(assetId, (assetRefs.get(assetId) ?? 0) + 1);
  }

  const appended: ExecutedStep[] = [];

  for (const step of plan) {
    if (marked.has(step.step)) {
      continue;
    }

    let count = 0;
    switch (step.step) {
      case "faceMatches.deleted":
        count = (await repo.collection(COLLECTIONS.faceMatches).deleteMany(filter, { session }))
          .deletedCount;
        break;
      case "selfies.deleted":
        count = (await repo.collection(COLLECTIONS.selfies).deleteMany(filter, { session }))
          .deletedCount;
        break;
      case "attendeeEventProfiles.deleted":
        count = (
          await repo.collection(COLLECTIONS.attendeeEventProfiles).deleteMany(filter, { session })
        ).deletedCount;
        break;
      case "notifications.deleted":
        count = (
          await repo
            .collection(COLLECTIONS.notifications)
            .deleteMany({ userId: request.subject.userId }, { session })
        ).deletedCount;
        break;
      case "storageObjects.deleted":
        count = await purgeStorageObjects(repo, assetRefs, session);
        break;
      case "export.build":
        await buildExport(input, now);
        count = 1;
        break;
    }

    const marker: ExecutedStep = { step: step.step, count, at: now };
    await requests.updateOne(
      { _id: request._id },
      { $push: { executionLog: marker } },
      { session }
    );
    appended.push(marker);
  }

  await requests.updateOne(
    { _id: request._id },
    { $set: { status: "completed", completedAt: now, updatedAt: now } },
    { session }
  );

  // One announcement per request: a re-run (every step already marked, or a
  // retried execute) must not page the subject a second time. The pre-read is
  // required inside a transaction — a duplicate-key abort would roll the run back.
  const tenantId = request.scope?.tenantIds?.[0];
  const eventKey =
    plan[0]?.step === "export.build"
      ? "privacy.export.ready"
      : plan.length > 0
        ? "privacy.erasure.completed"
        : null;
  if (tenantId !== undefined && eventKey !== null) {
    const dedupeKey = `${eventKey}:${request._id.toHexString()}`;
    const already = await findDomainEventByDedupeKey(dedupeKey, { db, session });
    if (already === null) {
      await emitDomainEvent(
        {
          eventKey,
          tenantId: tenantId.toHexString(),
          actorRef: { kind: "admin", id: actorId },
          subjectRef: { kind: request.subject.kind, id: subjectRefId(request.subject) },
          payload: { requestType: request.requestType },
          dedupeKey,
        },
        { db, session }
      );
    }
  }

  return { steps: appended };
}

/**
 * Decrement or purge the storage objects the erased selfies referenced.
 *
 * @param repo - The platform repository.
 * @param assetRefs - `assetId -> how many of the subject's selfies referenced it`.
 * @param session - The transaction.
 * @returns The number of objects purged (the `refCount` reached 0).
 */
async function purgeStorageObjects(
  repo: ReturnType<typeof platformRepo>,
  assetRefs: ReadonlyMap<string, number>,
  session: ClientSession
): Promise<number> {
  const assets = repo.collection(COLLECTIONS.mediaAssets);
  let purged = 0;

  for (const [assetId, refs] of assetRefs) {
    if (!ObjectId.isValid(assetId)) {
      continue;
    }
    const _id = new ObjectId(assetId);
    const asset = (await assets.findOne({ _id }, { session })) as Document | null;
    if (asset === null) {
      continue;
    }
    const remaining = Number(asset.refCount ?? 0) - refs;
    if (remaining <= 0) {
      await assets.deleteOne({ _id }, { session });
      purged += 1;
    } else {
      await assets.updateOne({ _id }, { $inc: { refCount: -refs } }, { session });
    }
  }

  return purged;
}

/**
 * Build the subject's export: the manifest bytes through the storage port and
 * the `media_assets` row that names them (§8.1).
 *
 * @param input - The execution's database, session and request row.
 * @param now - The instant the export is stamped with.
 * @returns Nothing; the row and the asset are the record.
 */
async function buildExport(input: ExecuteDsrInput, now: Date): Promise<void> {
  const manifest = Buffer.from(
    JSON.stringify({
      requestId: input.request._id.toHexString(),
      requestType: input.request.requestType,
      subject: subjectRefId(input.request.subject),
      generatedAt: now.toISOString(),
      format: EXPORT_FORMAT,
    })
  );
  const objectKey = `${input.request._id.toHexString()}.json`;
  await getObjectStorage().putObject("exports", objectKey, manifest, "application/json");

  const assetId = new ObjectId();
  await platformRepo(input.db)
    .collection(COLLECTIONS.mediaAssets)
    .insertOne(
      {
        _id: assetId,
        tenantId: input.request.scope?.tenantIds?.[0]?.toHexString() ?? null,
        contentHash: `sha256:${sha256Hex(manifest.toString())}`,
        kind: "export",
        storage: {
          locationKey: "exports",
          objectKey,
          bytes: manifest.byteLength,
          contentType: "application/json",
          storedAt: now,
        },
        status: "stored",
        refCount: 1,
        createdAt: now,
        purgedAt: null,
      },
      { session: input.session }
    );

  await platformRepo(input.db)
    .collection(COLLECTIONS.dataSubjectRequests)
    .updateOne(
      { _id: input.request._id },
      { $set: { exportAssetId: assetId } },
      { session: input.session }
    );
}
