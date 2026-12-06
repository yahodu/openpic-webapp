import { describe, expect, it } from "vitest";

import type { DsrRequestType } from "@/server/compliance/data-request";
import { buildStepPlan, validateStatusTransition } from "@/server/compliance/dsr-execution";
import type { DsrStatus } from "@/server/compliance/dsr-execution";

/**
 * U1/U2 — the two pure rules of a counted DSR execution (OP-150, contract
 * §9.8/§8.1, schema §20.3; ADR-1019).
 *
 * `POST /admin/data-requests/{id}/execute` is a *counted* job: every collection
 * it touches appends `{step, count, at}` to `executionLog`, and that log is the
 * evidence the privacy officer shows an auditor ("we deleted 412 embeddings and
 * 1,904 matches", §8.1). Two decisions carry that promise and neither needs a
 * database, a clock or a request:
 *
 *   - **which steps run, in which order** — a plan derived from `requestType`;
 *   - **whether a status change is legal** — the `received → verifying →
 *     in_progress → completed|rejected` ladder of schema §20.3, with
 *     `rejectionReason` mandatory on `rejected` (contract §9.8).
 *
 * ## Contract expected of the implementation
 *
 * `@/server/compliance/dsr-execution` exports:
 *
 *   - `buildStepPlan({ requestType, subject: { kind } }) → readonly DsrStep[]`
 *     where a step is `{ step: string; collection: string | null }`:
 *     `step` is the `executionLog` key, `collection` the registered
 *     `COLLECTIONS` name the step deletes from, or `null` for the export build
 *     (which deletes nothing).
 *   - `validateStatusTransition({ from, to, rejectionReason? })` →
 *     `{ allowed: true }` or `{ allowed: false, reason }`, where `reason` is
 *     `"invalid_transition"` or `"rejection_reason_required"`.
 *
 * ## Assumptions recorded in ADR-1019
 *
 * - **The plan names the collections, not the filters.** The subject refs and
 *   the scope are applied by the executor, because a plan built at request time
 *   from one row must never carry a different row's ids.
 * - **`notifications` is a user-only step.** An anonymous attendee session has
 *   no account, so it owns no notification row; the plan for that subject omits
 *   the step rather than running a no-op delete.
 * - **A rejected request may reject from any open state**, and `completed` /
 *   `rejected` are terminal: they are the two statuses the contract treats as
 *   closed (§20.3's partial index on open statuses; the SLA job's
 *   `CLOSED_STATUSES`). A forward move may not skip a rung.
 */

/** An attendee's own biometric rows, in the order the executor must delete them. */
const ERASURE_STEPS_FOR_USER = [
  "faceMatches.deleted",
  "selfies.deleted",
  "attendeeEventProfiles.deleted",
  "notifications.deleted",
  "storageObjects.deleted",
] as const;

/** The same plan for a subject with no account: no `notifications` row exists. */
const ERASURE_STEPS_FOR_ANONYMOUS = [
  "faceMatches.deleted",
  "selfies.deleted",
  "attendeeEventProfiles.deleted",
  "storageObjects.deleted",
] as const;

/** The one step an access/portability request runs; it deletes nothing. */
const EXPORT_STEPS = ["export.build"] as const;

/** The plan's ordered step names. */
function stepNames(plan: readonly { readonly step: string }[]): readonly string[] {
  return plan.map((entry) => entry.step);
}

/** The plan's ordered collection names (`null` for the export build). */
function stepCollections(
  plan: readonly { readonly collection: string | null }[]
): readonly (string | null)[] {
  return plan.map((entry) => entry.collection);
}

describe("U1: the step plan per request type and subject", () => {
  it("U1: an erasure of a user's account plans the five subject-scoped deletions in order", () => {
    const plan = buildStepPlan({ requestType: "erasure", subject: { kind: "user" } });

    expect(stepNames(plan)).toEqual([...ERASURE_STEPS_FOR_USER]);
    expect(stepCollections(plan)).toEqual([
      "face_matches",
      "selfies",
      "attendee_event_profiles",
      "notifications",
      "media_assets",
    ]);
  });

  it("U1: an erasure of an anonymous attendee plans no notification deletion", () => {
    const plan = buildStepPlan({ requestType: "erasure", subject: { kind: "anonymous" } });

    expect(stepNames(plan)).toEqual([...ERASURE_STEPS_FOR_ANONYMOUS]);
    expect(stepNames(plan)).not.toContain("notifications.deleted");
  });

  it.each<{ readonly requestType: DsrRequestType }>([
    { requestType: "access" },
    { requestType: "portability" },
  ])("U1: a $requestType request plans the export build and no deletion", ({ requestType }) => {
    const plan = buildStepPlan({ requestType, subject: { kind: "user" } });

    expect(stepNames(plan)).toEqual([...EXPORT_STEPS]);
    expect(stepCollections(plan)).toEqual([null]);
  });

  it("U1: the same subject always gets the same plan, whatever the account age", () => {
    const first = buildStepPlan({ requestType: "erasure", subject: { kind: "user" } });
    const second = buildStepPlan({ requestType: "erasure", subject: { kind: "user" } });

    expect(second).toEqual(first);
  });
});

describe("U2: the status-transition validator", () => {
  it.each<{ readonly from: DsrStatus; readonly to: DsrStatus }>([
    { from: "received", to: "verifying" },
    { from: "verifying", to: "in_progress" },
    { from: "in_progress", to: "completed" },
  ])("U2: allows $from -> $to", ({ from, to }) => {
    const verdict = validateStatusTransition({ from, to });

    expect(verdict).toEqual({ allowed: true });
  });

  it.each<{ readonly from: DsrStatus }>([
    { from: "received" },
    { from: "verifying" },
    { from: "in_progress" },
  ])("U2: allows $from -> rejected when a rejection reason is supplied", ({ from }) => {
    const verdict = validateStatusTransition({
      from,
      to: "rejected",
      rejectionReason: "The request duplicates an earlier filing.",
    });

    expect(verdict).toEqual({ allowed: true });
  });

  it.each<{ readonly reason: string | null | undefined; readonly label: string }>([
    { reason: undefined, label: "no rejectionReason at all" },
    { reason: null, label: "a null rejectionReason" },
    { reason: "", label: "an empty rejectionReason" },
    { reason: "   ", label: "a whitespace-only rejectionReason" },
  ])("U2: refuses rejected with $label", ({ reason }) => {
    const verdict = validateStatusTransition({
      from: "received",
      to: "rejected",
      ...(reason === undefined ? {} : { rejectionReason: reason }),
    });

    expect(verdict).toEqual({ allowed: false, reason: "rejection_reason_required" });
  });

  it.each<{ readonly from: DsrStatus; readonly to: DsrStatus }>([
    { from: "received", to: "in_progress" },
    { from: "received", to: "completed" },
    { from: "verifying", to: "completed" },
    { from: "in_progress", to: "verifying" },
    { from: "in_progress", to: "received" },
    { from: "completed", to: "received" },
    { from: "rejected", to: "verifying" },
  ])("U2: refuses the illegal transition $from -> $to", ({ from, to }) => {
    const verdict = validateStatusTransition({ from, to, rejectionReason: "A reason." });

    expect(verdict).toEqual({ allowed: false, reason: "invalid_transition" });
  });

  it.each<{ readonly terminal: DsrStatus }>([{ terminal: "completed" }, { terminal: "rejected" }])(
    "U2: treats $terminal as terminal, including a same-state merge",
    ({ terminal }) => {
      const verdict = validateStatusTransition({
        from: terminal,
        to: terminal,
        rejectionReason: "A reason.",
      });

      expect(verdict).toEqual({ allowed: false, reason: "invalid_transition" });
    }
  );
});
