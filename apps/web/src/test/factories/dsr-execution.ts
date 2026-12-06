import { Binary, ObjectId } from "mongodb";

/**
 * DSR execution fixtures (OP-150, schema §16.1/§16.3/§16.4/§17.3/§17.5/§20.3).
 *
 * The erasure is a bounded, counted sequence of `deleteMany` calls scoped by
 * subject refs (contract §8.1), so every case needs the same seven row shapes:
 * the request itself, the attendee's selfies and matches, the profile that ties
 * them together, the notifications an account owns, and the storage objects
 * those rows are the only reference to. The organizer's `event_images` and
 * `imageFaces` are built here too, because the scope question ("may this delete
 * organizer content?") is answered by their survival, not by their absence.
 *
 * Every row is tenant-scoped through `tenantId` set to the **hex string** the
 * `events` row and `tenantRepo(tenantKey)` carry (OP-149's fixture rule), while
 * `eventId`, `profileId`, `userId` and `assetId` stay `ObjectId`s exactly as the
 * owning routes store them.
 */

/** A subject of a data-subject request (schema §20.3, §16.4). */
export type DsrSubject =
  | { readonly kind: "user"; readonly userId: ObjectId }
  | { readonly kind: "anonymous"; readonly attendeeSessionId: string };

/** The tenant and event every fixture row belongs to. */
export interface DsrScope {
  readonly tenantKey: string;
  readonly eventId: ObjectId;
}

/** One counted execution step as the request row stores it (§20.3). */
export interface StoredExecutionStep {
  readonly step: string;
  readonly count: number;
  readonly at: Date;
}

/** The request types this lane executes (contract §8.1, §9.8). */
export type ExecutableRequestType = "access" | "erasure" | "portability";

/** The stored statuses of a request (§20.3). */
export type DsrStatus = "received" | "verifying" | "in_progress" | "completed" | "rejected";

/**
 * Build the tenant/event pair every row in one case shares.
 *
 * @returns A tenant key (hex) and an event id.
 */
export function makeDsrScope(): DsrScope {
  return { tenantKey: new ObjectId().toHexString(), eventId: new ObjectId() };
}

/**
 * Build one `dataSubjectRequests` row as `POST /me/data-requests` writes it.
 *
 * @param input - The owning scope, the subject and the lifecycle fields.
 * @returns The stored row.
 */
export function makeDsrRequestRow(input: {
  readonly scope: DsrScope;
  readonly subject: DsrSubject;
  readonly requestId?: ObjectId;
  readonly requestType?: ExecutableRequestType;
  readonly status?: DsrStatus;
  readonly executionLog?: readonly StoredExecutionStep[];
  readonly slaDueAt?: Date;
  readonly receivedAt?: Date;
  readonly completedAt?: Date | null;
  readonly regulation?: "gdpr" | "dpdpa";
}): Record<string, unknown> {
  const receivedAt = input.receivedAt ?? new Date("2026-12-01T09:00:00.000Z");
  return {
    _id: input.requestId ?? new ObjectId(),
    requestType: input.requestType ?? "erasure",
    subject: input.subject,
    regulation: input.regulation ?? "dpdpa",
    status: input.status ?? "in_progress",
    slaDueAt: input.slaDueAt ?? new Date("2027-03-01T09:00:00.000Z"),
    scope: { tenantIds: [new ObjectId(input.scope.tenantKey)], eventIds: [input.scope.eventId] },
    executionLog: [...(input.executionLog ?? [])],
    exportAssetId: null,
    completedAt: input.completedAt ?? null,
    rejectionReason: null,
    receivedAt,
    schemaVersion: 1,
    createdAt: receivedAt,
    updatedAt: receivedAt,
  };
}

/**
 * Build one `selfies` row (schema §16.4).
 *
 * @param input - The scope, the subject, the profile and the asset.
 * @returns The stored row.
 */
export function makeSelfieRow(input: {
  readonly scope: DsrScope;
  readonly subject: DsrSubject;
  readonly profileId: ObjectId;
  readonly assetId: ObjectId;
  readonly selfieId?: ObjectId;
  readonly isActive?: boolean;
}): Record<string, unknown> {
  return {
    _id: input.selfieId ?? new ObjectId(),
    tenantId: input.scope.tenantKey,
    eventId: input.scope.eventId,
    subject: input.subject,
    profileId: input.profileId,
    assetId: input.assetId,
    spaceKey: "arcface_r100_512",
    // BinData subtype 9 is what the worker writes (§16.4); nothing in this
    // lane reads the bytes, only the row's existence.
    embedding: new Binary(Buffer.alloc(8), 9),
    isActive: input.isActive ?? true,
    createdAt: new Date("2026-11-20T10:00:00.000Z"),
    expireAt: new Date("2027-02-18T10:00:00.000Z"),
  };
}

/**
 * Build one `face_matches` row (schema §17.5), carrying the subject ref the
 * erasure deletes by.
 *
 * @param input - The scope, the subject, the profile, the selfie and the index.
 * @returns The stored row.
 */
export function makeFaceMatchRow(input: {
  readonly scope: DsrScope;
  readonly subject: DsrSubject;
  readonly profileId: ObjectId;
  readonly selfieId: ObjectId;
  readonly imageId?: ObjectId;
  readonly faceIndex: number;
}): Record<string, unknown> {
  return {
    _id: new ObjectId(),
    tenantId: input.scope.tenantKey,
    eventId: input.scope.eventId,
    profileId: input.profileId,
    subject: input.subject,
    imageId: input.imageId ?? new ObjectId(),
    faceIndex: input.faceIndex,
    selfieId: input.selfieId,
    similarity: 0.82,
    confidence: "strong",
    spaceKey: "arcface_r100_512",
    modelKey: "insightface-antelopev2-2026-03",
    createdAt: new Date("2026-11-21T10:00:00.000Z"),
  };
}

/**
 * Build one `attendee_event_profiles` row (schema §15.3).
 *
 * @param input - The scope and the subject.
 * @returns The stored row.
 */
export function makeAttendeeProfileRow(input: {
  readonly scope: DsrScope;
  readonly subject: DsrSubject;
  readonly profileId?: ObjectId;
}): Record<string, unknown> {
  return {
    _id: input.profileId ?? new ObjectId(),
    tenantId: input.scope.tenantKey,
    eventId: input.scope.eventId,
    subject: input.subject,
    status: "ready",
    matchCount: 0,
    createdAt: new Date("2026-11-19T10:00:00.000Z"),
    updatedAt: new Date("2026-11-19T10:00:00.000Z"),
  };
}

/**
 * Build one `notifications` row (schema §19.2).
 *
 * @param input - The owning user and the tenant the notification belongs to.
 * @returns The stored row.
 */
export function makeNotificationRow(input: {
  readonly userId: ObjectId;
  readonly tenantKey: string;
  readonly typeKey?: string;
}): Record<string, unknown> {
  return {
    _id: new ObjectId(),
    userId: input.userId,
    tenantId: input.tenantKey,
    typeKey: input.typeKey ?? "privacy.dsr.received",
    readAt: null,
    createdAt: new Date("2026-11-22T10:00:00.000Z"),
    expireAt: new Date("2027-02-20T10:00:00.000Z"),
  };
}

/**
 * Build one `media_assets` row (schema §16.1) — the row whose `refCount` decides
 * whether a storage object is purged.
 *
 * @param input - The scope, the asset id, the kind and the live-reference count.
 * @returns The stored row.
 */
export function makeMediaAssetRow(input: {
  readonly scope: DsrScope;
  readonly assetId?: ObjectId;
  readonly kind?: "event_image" | "selfie" | "export";
  readonly refCount: number;
}): Record<string, unknown> {
  const bytes = 1_024;
  return {
    _id: input.assetId ?? new ObjectId(),
    tenantId: input.scope.tenantKey,
    contentHash: `sha256:${new ObjectId().toHexString()}${new ObjectId().toHexString()}`,
    kind: input.kind ?? "selfie",
    storage: {
      locationKey: "originals",
      objectKey: new ObjectId().toHexString(),
      bytes,
      contentType: "image/jpeg",
      checksum: "sha256:0",
      storedAt: new Date("2026-11-19T10:00:00.000Z"),
    },
    status: "stored",
    refCount: input.refCount,
    createdAt: new Date("2026-11-19T10:00:00.000Z"),
    purgedAt: null,
  };
}

/**
 * Build one organizer `event_images` row (schema §16.3) — content the erasure
 * must never touch.
 *
 * @param input - The scope and the asset the row joins.
 * @returns The stored row.
 */
export function makeEventImageRow(input: {
  readonly scope: DsrScope;
  readonly assetId: ObjectId;
}): Record<string, unknown> {
  return {
    _id: new ObjectId(),
    tenantId: input.scope.tenantKey,
    eventId: input.scope.eventId,
    assetId: input.assetId,
    uploadedByUserId: new ObjectId(),
    uploadBatchId: new ObjectId(),
    sequence: 1,
    faceCount: 1,
    visibility: "visible",
    processing: { status: "done", attempts: 0, leaseExpiresAt: null, workerId: null },
    createdAt: new Date("2026-11-18T10:00:00.000Z"),
    deletedAt: null,
  };
}

/**
 * Build one organizer `imageFaces` row (schema §17.3) — the vector-indexed
 * biometric data of the organizer's own images.
 *
 * @param input - The scope and the image the face belongs to.
 * @returns The stored row.
 */
export function makeImageFaceRow(input: {
  readonly scope: DsrScope;
  readonly imageId: ObjectId;
  readonly faceIndex?: number;
}): Record<string, unknown> {
  return {
    _id: new ObjectId(),
    tenantId: input.scope.tenantKey,
    eventId: input.scope.eventId,
    imageId: input.imageId,
    assetId: new ObjectId(),
    faceIndex: input.faceIndex ?? 0,
    detScore: 0.94,
    vectors: { arcface_r100_512: new Binary(Buffer.alloc(8), 9) },
    spaceKeys: ["arcface_r100_512"],
    createdAt: new Date("2026-11-18T10:05:00.000Z"),
  };
}

/**
 * Build one `consents` row (schema §15.4) — the evidence a policy keeps.
 *
 * @param input - The user whose consent was recorded.
 * @returns The stored row.
 */
export function makeConsentRow(input: { readonly userId: ObjectId }): Record<string, unknown> {
  return {
    _id: new ObjectId(),
    userId: input.userId,
    purpose: "biometric_processing",
    policyVersion: "biometric-2026-03",
    policyDocumentHash: "sha256:abc",
    grantedAt: new Date("2026-11-01T10:00:00.000Z"),
    withdrawnAt: null,
    eventId: null,
    method: "signup",
  };
}
