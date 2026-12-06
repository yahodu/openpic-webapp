/**
 * Unit — the derived selfie rejection reason (OP-175; contract §10.3.3, §6.4;
 * schema §16.4; openpic-worker ADR-0026).
 *
 * The worker never writes `selfies.quality` (§1.2 of the worker's conventions),
 * so a refused selfie arrives at the report route as two facts only:
 * `quality.faceCount` and `quality.accepted`. The attendee-facing reason is
 * therefore **derived on the server**, and this file is the derivation's
 * contract.
 *
 * Three things are being pinned:
 *
 * - **The table is fixed.** Zero faces is `no_face_detected`, more than one face
 *   is `multiple_faces`, one face the pipeline refused is `low_quality`. The
 *   three strings are the existing keys of `REJECTION_DETAILS`
 *   (`@/server/attendee/status-detail`), i.e. the §6.4 `statusDetail` codes, so
 *   the derivation invents no fourth string and changes no §6.4 copy.
 * - **A photo that was accepted has no quality refusal.** `{faceCount: 1,
 *   accepted: true}` and a missing quality block both derive `null`: a liveness
 *   failure renders from `processing.lastError.code` (§6.4), never from this
 *   field.
 * - **The derivation reads the quality block, never the error code.** The
 *   function takes the quality block alone, so a worker string cannot become an
 *   attendee-facing reason (§16.4's stable code rule).
 */

import { describe, expect, it } from "vitest";

import { resolveStatus } from "@/server/attendee/status-detail";
import { selfieRejectionReason } from "@/server/internal/worker-report";

/** The two quality facts a selfie report carries (§10.3.2). */
interface ReportedQuality {
  readonly faceCount: number;
  readonly accepted: boolean;
}

/** The three §6.4 codes the derivation may answer. */
type RejectionReason = "no_face_detected" | "multiple_faces" | "low_quality";

/**
 * The derivation table: the reported quality block → the attendee-facing reason.
 *
 * The `> 1` rule is pinned at both `2` and `5`, because "more than one face" is
 * a threshold, not a single case.
 */
const DERIVATION_CASES: readonly (readonly [
  string,
  ReportedQuality | undefined,
  RejectionReason | null,
])[] = [
  ["zero faces", { faceCount: 0, accepted: false }, "no_face_detected"],
  ["one face the pipeline refused", { faceCount: 1, accepted: false }, "low_quality"],
  ["two faces", { faceCount: 2, accepted: false }, "multiple_faces"],
  ["five faces", { faceCount: 5, accepted: false }, "multiple_faces"],
  ["one accepted face", { faceCount: 1, accepted: true }, null],
  ["no quality block at all", undefined, null],
];

describe("the derived selfie rejection reason", () => {
  it.each(DERIVATION_CASES)("U1: derives %s as %s", (_label, quality, expected) => {
    expect(selfieRejectionReason(quality)).toBe(expected);
  });

  it.each<readonly [RejectionReason]>([["no_face_detected"], ["multiple_faces"], ["low_quality"]])(
    "U2: renders %s through its own existing §6.4 statusDetail",
    (reason) => {
      // The vocabulary is closed: every derived reason is already a key of
      // REJECTION_DETAILS, so `resolveStatus` renders that reason's own copy. An
      // invented fourth string would fall back to `processing_failed` and red here.
      const resolved = resolveStatus({ status: "failed", matchCount: 0, rejectionReason: reason });

      expect(resolved.statusDetail?.code).toBe(reason);
    }
  );

  it("U4: takes only the quality block, so an error code cannot influence the reason", () => {
    // The function's whole input is the quality block (§16.4's stable-code rule):
    // a worker string such as `quality_rejected` must never reach a browser.
    expect(selfieRejectionReason).toHaveLength(1);
  });
});
