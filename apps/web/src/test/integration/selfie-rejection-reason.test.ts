/**
 * Integration / contract — the report route derives the attendee rejection
 * reason (OP-175; contract §10.3.3, §6.4; schema §16.4/§18.2/§19.1;
 * openpic-worker ADR-0026).
 *
 * The worker is forbidden to write `selfies.quality` (§1.2 of its conventions),
 * so a refused selfie arrives carrying two facts only — `quality.faceCount` and
 * `quality.accepted` — and the server must turn them into the stable attendee
 * reason. Those rows are driven **through** `POST /api/v1/internal/worker/report`
 * with no `quality.rejectionReason` seeded by hand, which is what the sibling
 * notification spec does not do: there the field is written before the report,
 * so a route that derives nothing still passes it.
 *
 * Two assertions per row, because the two are not the same write:
 *
 * - the stored `selfies.quality.rejectionReason` — the field §6.4's poll reads;
 * - the published `attendee.selfie.rejected` payload's `reason` — the field the
 *   feed template renders. The payload is built from the row read **before**
 *   the `$set` (`report/route.ts:144` vs `:310`), so an implementation that only
 *   extends the `$set` still publishes `null`. That is the bug this file exists
 *   to catch.
 *
 * A selfie id is the announcement's dedupe key, so every row submits its own
 * selfie: one case cannot consume another's only notification.
 *
 * Four further arms are pinned here because a report that merely refuses a
 * photo cannot see them:
 *
 * - only a **terminal** failure owns a refusal — a `done`, a `skipped` and a
 *   retry that returns the row to `queued` store no reason and announce
 *   nothing, even when they carry a non-accepted quality block (§10.3.3);
 * - a reason **already recorded on the row** is the durable verdict: the route
 *   derives only when the row has none, so a reprocessed selfie that refuses
 *   again keeps the copy of its first refusal;
 * - and that recorded reason is **cleared by a success**: a reprocessed selfie
 *   that reports `done` with an accepted quality block must not keep — nor
 *   answer on the wire — a stale refusal, because §10.3.3 never stores
 *   `accepted: true` beside a reason. A `queued` retry keeps it (the route sets
 *   the profile to `failed`, and §6.4 renders the stored reason as the
 *   attendee's `statusDetail` while the retry runs) and a `skipped` item keeps
 *   it too (the route publishes no profile status, so the last recorded
 *   refusal still describes the row).
 *
 * And on those two arms the kept reason rides beside an **accepted** quality
 * block: the `$set` writes `quality.accepted` for every outcome that carries a
 * block (`report/route.ts:248-249`) while the clear is gated on `done` alone
 * (`report/route.ts:262`). A `queued` retry or a `skipped` item reporting
 * `{ faceCount: n, accepted: true }` therefore stores — and answers on the wire
 * — `accepted: true` beside the recorded reason. §10.3.3's "never answers
 * `accepted: true` beside a refusal" is the `done` arm's rule, not a global
 * invariant; the last three cases pin the measured shape so the sentence
 * cannot drift into one it does not hold.
 */

import { ObjectId } from "mongodb";
import { describe, expect, it } from "vitest";

import { COLLECTIONS } from "@/server/db/collections";

import {
  app,
  claimSelfie,
  LEASEHOLDER,
  pollParticipation,
  profileRow,
  REPORT_PATH,
  submittedSelfie,
  signedPost,
  workerReportHandler,
  type SelfieFixture,
} from "../helpers/internal-worker-harness";
import { bodyOf } from "../helpers/selfie-flow";

/** The catalogue key the refusal is announced under (design §4.8). */
const REJECTED = "attendee.selfie.rejected";

/** The two quality facts a selfie report carries (§10.3.2). */
interface ReportedQuality {
  readonly faceCount: number;
  readonly accepted: boolean;
}

/** The stored `selfies.quality` block, as these cases read it (§16.4). */
interface StoredQuality {
  readonly faceCount?: number;
  readonly accepted?: boolean;
  readonly rejectionReason?: string | null;
}

/** A stored `selfies` row reduced to the fields this file asserts. */
interface StoredSelfie {
  readonly quality?: StoredQuality | null;
  readonly processing?: { readonly status?: string } | null;
}

/** The stored outbox row, as these cases read it (§7.7). */
interface EmittedRow {
  readonly payload: Record<string, unknown>;
}

/**
 * The stored selfie row.
 *
 * @param selfieId - The selfie to read.
 * @returns The row's quality block.
 */
async function storedSelfie(selfieId: string): Promise<StoredSelfie> {
  const row = await app.db.collection(COLLECTIONS.selfies).findOne({ _id: new ObjectId(selfieId) });
  if (row === null) {
    throw new Error(`expected a stored selfie ${selfieId}`);
  }
  return row as unknown as StoredSelfie;
}

/**
 * The `attendee.selfie.rejected` rows the report has published so far.
 *
 * @returns The outbox rows, oldest first.
 */
async function emittedRejections(): Promise<readonly EmittedRow[]> {
  const rows = await app.db
    .collection(COLLECTIONS.domainEvents)
    .find({ eventKey: REJECTED })
    .sort({ _id: 1 })
    .toArray();
  return rows as unknown as readonly EmittedRow[];
}

/**
 * Submit one selfie and claim it, so the report that follows is meaningful
 * (§10.3.1's claim precedes the report).
 *
 * @param prefix - The suite-local identity/slug prefix.
 * @returns The fixture, with a claimed selfie row.
 */
async function claimedSelfie(prefix: string): Promise<SelfieFixture> {
  const fixture = await submittedSelfie(prefix, prefix);
  await claimSelfie(fixture.selfieId, LEASEHOLDER);
  return fixture;
}

/**
 * Spend a retryable item's attempt budget, so the failure it reports is
 * terminal rather than a `queued` retry that announces nothing (§10.3.3).
 *
 * The claim that follows increments `attempts` to this budget, which is what
 * makes `retryable: true` land on `failed`.
 *
 * @param selfieId - The selfie whose budget to shrink.
 */
async function exhaustAttemptBudget(selfieId: string): Promise<void> {
  await app.db
    .collection(COLLECTIONS.selfies)
    .updateOne({ _id: new ObjectId(selfieId) }, { $set: { "processing.maxAttempts": 1 } });
}

/**
 * Return a settled selfie to the queue with a reason already recorded on the
 * row — what a reprocess (or an admin requeue of a terminal failure) leaves
 * behind (§10.3.3).
 *
 * @param selfieId - The selfie to requeue.
 * @param reason - The `quality.rejectionReason` the earlier attempt recorded.
 */
async function requeuedWithReason(selfieId: string, reason: string): Promise<void> {
  await app.db.collection(COLLECTIONS.selfies).updateOne(
    { _id: new ObjectId(selfieId) },
    {
      $set: {
        "quality.rejectionReason": reason,
        "processing.status": "queued",
        "processing.lastError": {
          code: "quality_rejected",
          message: "the photo did not meet the quality bar",
          at: new Date("2026-09-25T09:05:00.000Z"),
          retryable: false,
        },
      },
    }
  );
}

/**
 * A selfie the profile already reads, requeued with its refusal still recorded
 * — the row shape a successful reprocess starts from (§10.3.3).
 *
 * A submitted selfie leaves the profile's `activeSelfieId` null
 * (`selfie-submit.ts:207`); only a confirmation points it at the row. Point it
 * here, so §6.4's poll reports this row's stored verdict rather than none.
 *
 * @param prefix - The suite-local identity and slug prefix.
 * @returns The fixture, claimed, with the profile reading its row.
 */
async function confirmedThenRequeued(prefix: string): Promise<SelfieFixture> {
  const fixture = await submittedSelfie(prefix, prefix);
  await requeuedWithReason(fixture.selfieId, "multiple_faces");
  await claimSelfie(fixture.selfieId, LEASEHOLDER);
  await app.db
    .collection(COLLECTIONS.attendeeEventProfiles)
    .updateOne(
      { _id: new ObjectId(fixture.profileId) },
      { $set: { activeSelfieId: new ObjectId(fixture.selfieId) } }
    );
  return fixture;
}

/**
 * Report one selfie verdict, exactly as the worker does (§10.3.2).
 *
 * @param item - The `selfie` item's fields, without `kind`.
 * @returns The parsed `200` body.
 */
async function reportSelfie(item: Record<string, unknown>): Promise<Record<string, unknown>> {
  const response = await workerReportHandler(
    signedPost(REPORT_PATH, { workerId: LEASEHOLDER, items: [{ kind: "selfie", ...item }] })
  );
  return bodyOf(response, 200, "POST internal worker/report");
}

/**
 * The refusal the worker reports: a terminal failure whose reason lives only in
 * the quality block (openpic-worker ADR-0026 §D1/§D3).
 *
 * @param quality - The two reported facts.
 * @returns The item's fields, without `id` and `kind`.
 */
function refusedItem(quality: ReportedQuality): Record<string, unknown> {
  return {
    outcome: "failed",
    quality,
    error: {
      code: "quality_rejected",
      message: "the photo did not meet the quality bar",
      retryable: false,
    },
    matchesCreated: 0,
  };
}

/** One derivation row: the suite prefix, the reported quality, the reason. */
const DERIVATION_ROWS: readonly (readonly [string, ReportedQuality, string])[] = [
  ["op175-derive-zero-faces", { faceCount: 0, accepted: false }, "no_face_detected"],
  ["op175-derive-two-faces", { faceCount: 2, accepted: false }, "multiple_faces"],
  ["op175-derive-low-quality", { faceCount: 1, accepted: false }, "low_quality"],
];

describe("when a refused selfie reports a quality block", () => {
  it.each(DERIVATION_ROWS)("stores and publishes %s as %s", async (prefix, quality, expected) => {
    const fixture = await claimedSelfie(prefix);

    // Act
    const answer = await reportSelfie({ id: fixture.selfieId, ...refusedItem(quality) });

    // Assert: the row the §6.4 poll reads...
    expect(answer).toEqual({ applied: 1, leaseLost: 0, rejected: [] });
    expect((await storedSelfie(fixture.selfieId)).quality).toMatchObject({
      faceCount: quality.faceCount,
      accepted: false,
      rejectionReason: expected,
    });
    // ...and the payload the feed renders. This half reddens when the reason
    // is computed for the `$set` but the announcement still re-reads the
    // pre-write row (route.ts:144 vs :310).
    const rows = await emittedRejections();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.payload.reason).toBe(expected);
  });

  it("derives the reason from the quality block even when the error code disagrees", async () => {
    // The vocabulary is quality-driven (§16.4): a worker string is never the
    // attendee-facing reason, so the same `{faceCount: 0, accepted: false}`
    // answers `no_face_detected` whatever `error.code` says.
    const fixture = await claimedSelfie("op175-derive-code-ignored");

    // Act
    await reportSelfie({
      id: fixture.selfieId,
      outcome: "failed",
      quality: { faceCount: 0, accepted: false },
      error: { code: "liveness_failed", message: "screen replay detected", retryable: false },
      matchesCreated: 0,
    });

    // Assert
    expect((await storedSelfie(fixture.selfieId)).quality?.rejectionReason).toBe(
      "no_face_detected"
    );
    const rows = await emittedRejections();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.payload.reason).toBe("no_face_detected");
  });
});

describe("when a failed selfie carries no quality refusal", () => {
  it("publishes a null reason and writes none for an item with no quality block", async () => {
    const fixture = await submittedSelfie("op175-no-quality", "op175-no-quality");
    // `download_failed` is retryable, so the budget is spent first: only a
    // terminal failure announces anything (§10.3.3).
    await exhaustAttemptBudget(fixture.selfieId);
    await claimSelfie(fixture.selfieId, LEASEHOLDER);

    // Act
    const answer = await reportSelfie({
      id: fixture.selfieId,
      outcome: "failed",
      error: { code: "download_failed", message: "object storage answered 503", retryable: true },
      matchesCreated: 0,
    });

    // Assert
    expect(answer).toEqual({ applied: 1, leaseLost: 0, rejected: [] });
    expect((await storedSelfie(fixture.selfieId)).quality?.rejectionReason ?? null).toBeNull();
    const rows = await emittedRejections();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.payload.reason).toBeNull();
  });

  it("publishes a null reason for a liveness failure whose quality block was accepted", async () => {
    // §6.4 renders a liveness failure from `processing.lastError.code`; writing
    // a quality reason here would replace that detail with the wrong copy.
    const fixture = await claimedSelfie("op175-liveness-failed");

    // Act
    await reportSelfie({
      id: fixture.selfieId,
      outcome: "failed",
      quality: { faceCount: 1, accepted: true },
      liveness: { passed: false, score: 0.11 },
      error: { code: "liveness_failed", message: "screen replay detected", retryable: false },
      matchesCreated: 0,
    });

    // Assert: the accepted block is stored verbatim, with no reason added.
    expect((await storedSelfie(fixture.selfieId)).quality).toMatchObject({
      faceCount: 1,
      accepted: true,
    });
    expect((await storedSelfie(fixture.selfieId)).quality?.rejectionReason ?? null).toBeNull();
    const rows = await emittedRejections();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.payload.reason).toBeNull();
  });

  it("publishes a null reason when zero faces were reported as accepted", async () => {
    // Accepted wins over zero faces (openpic-worker ADR-0026 §D3): the quality
    // pass accepted the photograph, so the report stores the block verbatim and
    // invents no reason for it.
    const fixture = await claimedSelfie("op175-zero-faces-accepted");

    // Act
    await reportSelfie({ id: fixture.selfieId, ...refusedItem({ faceCount: 0, accepted: true }) });

    // Assert
    expect((await storedSelfie(fixture.selfieId)).quality).toMatchObject({
      faceCount: 0,
      accepted: true,
    });
    expect((await storedSelfie(fixture.selfieId)).quality?.rejectionReason).toBeUndefined();
    const rows = await emittedRejections();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.payload.reason).toBeNull();
  });

  it("publishes a null reason for a quality_rejected failure with no quality block", async () => {
    // The worker broke its contract by refusing the photo without the two
    // facts. Nothing can be derived from an absent block, and guessing
    // `low_quality` would invent a reason the pipeline never stated, so the row
    // records none and §6.4 renders the generic `processing_failed` copy.
    const fixture = await claimedSelfie("op175-refused-without-block");

    // Act
    const answer = await reportSelfie({
      id: fixture.selfieId,
      outcome: "failed",
      error: {
        code: "quality_rejected",
        message: "the photo did not meet the quality bar",
        retryable: false,
      },
      matchesCreated: 0,
    });

    // Assert
    expect(answer).toEqual({ applied: 1, leaseLost: 0, rejected: [] });
    expect((await storedSelfie(fixture.selfieId)).quality?.rejectionReason).toBeUndefined();
    const rows = await emittedRejections();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.payload.reason).toBeNull();
  });
});

describe("when a selfie settles without a refusal", () => {
  /** The two settled outcomes that never own a refusal (§10.3.3). */
  const SETTLED = ["done", "skipped"] as const;

  it.each(SETTLED)(
    "stores no reason and announces nothing for a %s selfie reporting a non-accepted quality block",
    async (outcome) => {
      const fixture = await claimedSelfie(`op175-${outcome}-zero-faces`);

      // Act: a quality block is the refusal's evidence, not the verdict.
      const answer = await reportSelfie({
        id: fixture.selfieId,
        outcome,
        quality: { faceCount: 0, accepted: false },
        matchesCreated: 0,
      });

      // Assert: the report applied, and neither write a refusal owns happened.
      expect(answer).toEqual({ applied: 1, leaseLost: 0, rejected: [] });
      const stored = await storedSelfie(fixture.selfieId);
      expect(stored.processing?.status).toBe(outcome);
      expect(stored.quality).toMatchObject({ faceCount: 0, accepted: false });
      expect(stored.quality?.rejectionReason).toBeUndefined();
      expect(await emittedRejections()).toHaveLength(0);
    }
  );
});

describe("when a retryable failure returns a selfie to the queue", () => {
  it("keeps the item queued, stores no reason and announces nothing", async () => {
    // `download_failed` is retryable and the budget is untouched (1 of 3), so
    // the verdict is not terminal (§10.3.3). The quality block rides along; it
    // must not turn a retry into a refusal the attendee is told about.
    const fixture = await claimedSelfie("op175-retry-with-quality");

    // Act
    const answer = await reportSelfie({
      id: fixture.selfieId,
      outcome: "failed",
      quality: { faceCount: 0, accepted: false },
      error: { code: "download_failed", message: "object storage answered 503", retryable: true },
      matchesCreated: 0,
    });

    // Assert
    expect(answer).toEqual({ applied: 1, leaseLost: 0, rejected: [] });
    const stored = await storedSelfie(fixture.selfieId);
    expect(stored.processing?.status).toBe("queued");
    expect(stored.quality).toMatchObject({ faceCount: 0, accepted: false });
    expect(stored.quality?.rejectionReason).toBeUndefined();
    expect(await emittedRejections()).toHaveLength(0);
  });
});

describe("when the row already carries a rejection reason", () => {
  it("keeps the recorded reason when a reprocessed selfie refuses for another reason", async () => {
    // A reprocess returns the row to `processing` with the first verdict still
    // recorded (§10.3.3). The recorded reason is the durable one: the attendee
    // keeps the copy of the refusal that was recorded, not a second verdict's.
    const fixture = await submittedSelfie("op175-requeued", "op175-requeued");
    await requeuedWithReason(fixture.selfieId, "multiple_faces");
    await claimSelfie(fixture.selfieId, LEASEHOLDER);

    // Act: this attempt refuses a face-less photo — a different reason.
    const answer = await reportSelfie({
      id: fixture.selfieId,
      ...refusedItem({ faceCount: 0, accepted: false }),
    });

    // Assert
    expect(answer).toEqual({ applied: 1, leaseLost: 0, rejected: [] });
    const stored = await storedSelfie(fixture.selfieId);
    expect(stored.processing?.status).toBe("failed");
    expect(stored.quality).toMatchObject({
      faceCount: 0,
      accepted: false,
      rejectionReason: "multiple_faces",
    });
    const rows = await emittedRejections();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.payload.reason).toBe("multiple_faces");
  });
});

describe("when a row that already carries a reason later succeeds", () => {
  it("clears the recorded reason and answers with none on the wire", async () => {
    // The reprocess accepts the photo the earlier attempt refused. §10.3.3
    // never stores `accepted: true` beside a reason, and §6.4's poll reads the
    // row verbatim (`me/route.ts:283`), so a stale reason would reach the
    // attendee.
    const fixture = await confirmedThenRequeued("op175-f5-success");

    // Act
    const answer = await reportSelfie({
      id: fixture.selfieId,
      outcome: "done",
      quality: { faceCount: 1, accepted: true },
      matchesCreated: 0,
    });

    // Assert: the report applied and the stored pair is the accepted one only.
    expect(answer).toEqual({ applied: 1, leaseLost: 0, rejected: [] });
    const stored = await storedSelfie(fixture.selfieId);
    expect(stored.quality).toMatchObject({ faceCount: 1, accepted: true });
    // The route's convention is absent-not-null (report/route.ts:248).
    expect(stored.quality?.rejectionReason).toBeUndefined();

    // ...and the poll answers the same pair.
    const me = await pollParticipation(fixture.world.event.slug, {
      cookie: fixture.world.cookie,
      ip: fixture.world.ip,
    });
    const selfie = me.selfie as { quality?: Record<string, unknown> } | null;
    expect(selfie?.quality).toEqual({ accepted: true, rejectionReason: null });

    // A requeue seeds no announcement and a success publishes none.
    expect(await emittedRejections()).toHaveLength(0);
  });

  it("keeps the recorded reason when a retryable failure returns it to the queue", async () => {
    // `download_failed` is retryable and the budget is untouched (1 of 3), so
    // this is a retry, not a terminal refusal (§10.3.3).
    const fixture = await confirmedThenRequeued("op175-f5-queued");

    // Act
    const answer = await reportSelfie({
      id: fixture.selfieId,
      outcome: "failed",
      quality: { faceCount: 0, accepted: false },
      error: { code: "download_failed", message: "object storage answered 503", retryable: true },
      matchesCreated: 0,
    });

    // Assert: the row is queued with its first refusal still recorded...
    expect(answer).toEqual({ applied: 1, leaseLost: 0, rejected: [] });
    const stored = await storedSelfie(fixture.selfieId);
    expect(stored.processing?.status).toBe("queued");
    expect(stored.quality?.rejectionReason).toBe("multiple_faces");
    // ...because the route sets the profile to `failed`, and §6.4 renders the
    // stored reason as the attendee's `statusDetail` mid-retry
    // (status-detail.ts:107), so clearing it would drop that copy.
    expect((await profileRow()).status).toBe("failed");
    // A retry announces nothing.
    expect(await emittedRejections()).toHaveLength(0);
  });

  it("keeps the recorded reason when the item is skipped", async () => {
    const fixture = await confirmedThenRequeued("op175-f5-skipped");

    // Act
    const answer = await reportSelfie({
      id: fixture.selfieId,
      outcome: "skipped",
      quality: { faceCount: 0, accepted: false },
      matchesCreated: 0,
    });

    // Assert: a `skipped` item publishes no profile status, so the last
    // recorded refusal still describes the row (§10.3.3).
    expect(answer).toEqual({ applied: 1, leaseLost: 0, rejected: [] });
    const stored = await storedSelfie(fixture.selfieId);
    expect(stored.processing?.status).toBe("skipped");
    expect(stored.quality?.rejectionReason).toBe("multiple_faces");
    expect(await emittedRejections()).toHaveLength(0);
  });
});

describe("when a queued or skipped report carries an accepted quality block", () => {
  it("stores the accepted block beside the kept reason on a queued retry", async () => {
    // Neither arm owns a verdict, so the recorded reason survives (§10.3.3).
    // The accepted block is written for every outcome that carries one
    // (report/route.ts:248-249) and the clear is gated on `done` alone
    // (report/route.ts:262), so both halves are stored at once.
    const fixture = await confirmedThenRequeued("op175-f5-queued-accepted");

    // Act
    const answer = await reportSelfie({
      id: fixture.selfieId,
      outcome: "failed",
      quality: { faceCount: 1, accepted: true },
      error: { code: "download_failed", message: "object storage answered 503", retryable: true },
      matchesCreated: 0,
    });

    // Assert
    expect(answer).toEqual({ applied: 1, leaseLost: 0, rejected: [] });
    const stored = await storedSelfie(fixture.selfieId);
    expect(stored.processing?.status).toBe("queued");
    expect(stored.quality).toEqual({
      faceCount: 1,
      accepted: true,
      rejectionReason: "multiple_faces",
    });
    // The route still sets the profile to `failed` (report/route.ts:274-289),
    // and §6.4 resolves the kept reason into the attendee's `statusDetail`
    // (status-detail.ts:107), so the refusal's copy survives the retry.
    expect((await profileRow()).status).toBe("failed");
    // A retry announces nothing.
    expect(await emittedRejections()).toHaveLength(0);
  });

  it("stores the accepted block beside the kept reason on a skipped item", async () => {
    const fixture = await confirmedThenRequeued("op175-f5-skipped-accepted");

    // Act
    const answer = await reportSelfie({
      id: fixture.selfieId,
      outcome: "skipped",
      quality: { faceCount: 1, accepted: true },
      matchesCreated: 0,
    });

    // Assert
    expect(answer).toEqual({ applied: 1, leaseLost: 0, rejected: [] });
    const stored = await storedSelfie(fixture.selfieId);
    expect(stored.processing?.status).toBe("skipped");
    expect(stored.quality).toEqual({
      faceCount: 1,
      accepted: true,
      rejectionReason: "multiple_faces",
    });
    // A `skipped` item publishes no profile status (report/route.ts:274), so
    // the seeded `processing` row is untouched and the recorded refusal keeps
    // describing the selfie (§10.3.3).
    expect((await profileRow()).status).toBe("processing");
    expect(await emittedRejections()).toHaveLength(0);
  });

  it("answers the accepted block beside the kept reason on the wire after a queued retry", async () => {
    const fixture = await confirmedThenRequeued("op175-f5-queued-accepted-wire");

    // Act
    await reportSelfie({
      id: fixture.selfieId,
      outcome: "failed",
      quality: { faceCount: 1, accepted: true },
      error: { code: "download_failed", message: "object storage answered 503", retryable: true },
      matchesCreated: 0,
    });

    // Assert: §6.4 reads the row verbatim (me/route.ts:281-284), so the pair
    // the row stores is the pair the browser is told.
    const me = await pollParticipation(fixture.world.event.slug, {
      cookie: fixture.world.cookie,
      ip: fixture.world.ip,
    });
    const selfie = me.selfie as { quality?: Record<string, unknown> } | null;
    expect(selfie?.quality).toEqual({ accepted: true, rejectionReason: "multiple_faces" });
    // The kept reason is still resolved into the attendee's copy
    // (status-detail.ts:107).
    expect(me.status).toBe("failed");
    const detail = me.statusDetail as { code?: string } | null;
    expect(detail?.code).toBe("multiple_faces");
  });
});
