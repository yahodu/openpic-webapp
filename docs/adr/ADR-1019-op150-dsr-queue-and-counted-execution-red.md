# ADR-1019 — OP-150 DSR queue and counted execution (RED)

- Status: Accepted (RED pin)
- Date: 2026-12-06
- Card: `t_30fd1a0b` (RED) → `t_1349bc1e` (GREEN), lane `7-Admin`, epic
  `Admin Compliance`
- Branch: `wt/t_30fd1a0b` (worktree `/root/openpic/openpic-webapp/.worktrees/t_30fd1a0b`)
- Number: **pool draw `1019`** from the `unallocated (future lanes)` pool
  (ADR-0300 §11 item 18; the `0300`–`0319` block is exhausted). At this base the
  four pool-mirror cells read `1019`; they advance to `1020`, no cell is
  lowered.
- **Consumers:** `apps/web/src/test/unit/admin-dsr-execution.test.ts` (24
  cases), `apps/web/src/test/integration/admin-data-requests.test.ts` (32
  cases), `apps/web/src/test/factories/dsr-execution.ts`. The modules the GREEN
  owes: `apps/web/src/server/compliance/dsr-execution.ts`,
  `apps/web/src/app/api/v1/admin/data-requests/route.ts`,
  `apps/web/src/app/api/v1/admin/data-requests/[id]/route.ts`,
  `apps/web/src/app/api/v1/admin/data-requests/[id]/execute/route.ts`, plus the
  `"data_request"` audit-target kind (both the `AdminMutationTarget` union and
  `AuditTargetKind`) and the route-registry + `docs/openapi.json` entries.
- References: contract §9.8, §8.1, §0.6, §0.12, §0.15, §9.1, §7.6/§7.7,
  §10.2; schema §20.3, §16.1, §16.3, §16.4, §17.3, §17.5, §15.3, §15.4
- Amends: none. Changes no production file. The OP-138 detail route's
  `export: z.null()` shortcut is **widened**, not replaced: its null arm stays
  pinned by OP-138's `I10`.

## Context

Contract §9.8 is three lines, and §8.1 is the sentence that gives them force:
`executionLog` is _"what turns 'we deleted your data' into evidence"_. A privacy
officer cannot prove an erasure from a `200 OK`; they need counts, and the
subject needs to read those counts back. Three things can go wrong quietly:

- **An uncounted deletion.** A purge that removes rows without appending a step
  looks completed and is unprovable.
- **A double count, or a gone step, after a crash.** The job is resumable by
  design ("step markers"), so a re-run must skip a finished step rather than
  count it twice or fail on the rows it already deleted.
- **A scope that escapes the subject.** The subject's own biometric rows are in
  `selfies`/`face_matches`; the organizer's `event_images`/`imageFaces` are
  content belonging to someone else. An attendee's DSR must never touch the
  latter — that is the lane's whole boundary.

## Decision

**D1 — the plan is pure and ordered.** `buildStepPlan({requestType, subject:
{kind}})` answers `{step, collection}[]`: erasure plans
`faceMatches.deleted`, `selfies.deleted`, `attendeeEventProfiles.deleted`,
then (only for a `user` subject) `notifications.deleted`, then
`storageObjects.deleted`; `access`/`portability` plan the single
`export.build` (collection `null`). A request type the lane does not execute
plans nothing. The subject refs and the scope are applied by the executor, never
baked into the plan.

**D2 — the transition validator is pure and terminal-aware.**
`received → verifying → in_progress → completed` are the only forward edges;
`rejected` is reachable from any open state and requires a non-blank
`rejectionReason`; `completed` and `rejected` are terminal, including a
same-state "merge". The verdict is a discriminated union
(`{allowed: true}` | `{allowed: false, reason}`), so a route cannot read a
refusal as an admission.

**D3 — the route's refusals reuse the shipped catalogue.** An illegal
transition is `422 validation_failed` with
`details.fields[0].code = "invalid_status_transition"` (the create-event
precedent, ADR-0520), a missing `rejectionReason` names
`details.fields[0].path = "rejectionReason"`, and a missing execute `reason`
is `422 reason_required` from `defineAdminMutation`. No Appendix A code is
invented.

**D4 — `execute` answers `202` after the steps are appended.** §9.8 says the
call runs the bounded purge/export and appends the counted steps; resumability
comes from the markers (D5), not from deferring the work past the response. A
deferred `after()` execution would make every count unobservable in a test and
in an incident.

**D5 — resumption is marker-driven.** A step whose marker is already in
`executionLog` is skipped: the second run appends no entry and cannot double a
count. The marker is the durable claim, so an interrupted run resumes from the
first unmarked step.

**D6 — the erasure scope is the subject's rows only.** `face_matches`,
`selfies` and `attendee_event_profiles` are deleted by subject refs across the
request's `scope.tenantIds`; `notifications` (user subjects only) by `userId`;
`media_assets` by the erased selfies' `assetId`, **only when `refCount` reaches
0** (schema §16.1), with the storage object deleted in the same step. `consents`
are evidence and are retained. `event_images` and `imageFaces` are never
enumerated by the plan, which is what makes I5 structural rather than a promise.

**D7 — the export is a stored `media_assets` row of kind `export` plus a signed
link.** Access/portability writes the manifest through the `ObjectStorage`
port, inserts the asset, stamps `exportAssetId`, emits `privacy.export.ready`,
and the subject's own §8.1 read (not a new route) serves
`{url, expiresAt, downloadsRemaining, bytes, format}` — `format` is
`"json+media"` and `downloadsRemaining` is the contract's `3`. `url` carries
`exp` and `sig`, mirroring §8.1's own example.

**D8 — completion is announced once.** Erasure emits
`privacy.erasure.completed` and export emits `privacy.export.ready`, one outbox
row each, `subjectRef` naming the subject (`user` id or anonymous session id).
The execute's audit row is written by `defineAdminMutation` with
`target.kind = "data_request"` and the request id.

## Assumptions (resolved unilaterally, flagged for the GREEN)

- **`in_progress` is the operator's precondition for `execute`.** §9.8 does not
  say the call transitions the row, and the ladder is a separate call; the
  fixtures seed `in_progress` so no auto-transition is invented. Execute always
  lands the row on `completed`.
- **A rejected request may reject from any open state**, not only from
  `in_progress`; the ladder's terminal set is the SLA job's `CLOSED_STATUSES`.
- **The selfie vector is the biometric scope.** The contract's "vectors live
  only on `imageFaces` and `selfies`" cannot mean an attendee DSR deletes
  organizer `imageFaces` (that would blind matching for every other attendee and
  contradicts I5), so `selfies.deleted` is the step that removes the subject's
  embedding and `faceEmbeddings.deleted` from §8.1's example is **not** part of
  the plan. The step vocabulary is the plan's, exactly.
- **A shared storage object survives at `refCount > 1`** with its count
  decremented — pinned by I1's shared-asset arm.
- **The 202 body is not pinned.** The counted evidence is asserted where §8.1
  exposes it (the subject's own read) and where it is stored (`executionLog`,
  `status`, `completedAt`, `exportAssetId`), so the GREEN is free to shape the
  operator's 202 envelope.

## Measurement

- **Honest RED at the cut:** `Cannot find package
'@/server/compliance/dsr-execution'` for the unit suite, and the three missing
  route modules for the integration suite; `tsc` reports exactly five `TS2307`
  (two for the one pure module).
- **Satisfiability proved with a throwaway near-fix** (four modules at the
  intended paths plus a widened `export` schema on the OP-138 detail route, all
  deleted/reverted before handoff): unit `24/24`; focused integration `32/32`;
  OP-138's own pack `47/47` (the widened `export` field keeps its null arm
  green).
- **Signature-stub pass** (a plan that names nothing, an allow-everything
  validator, three `500` routes), deleted before handoff: unit `17 red, 7 green
of 24` with `expected [] to deeply equal [ 'faceMatches.deleted', …(4) ]` and
  `expected { allowed: true } to deeply equal { allowed: false, …(1) }`;
  integration `28 red, 4 green of 32` with `expected 500 to be 202`,
  `expected 500 to be 200`, `expected 500 to be 401` and
  `expected {} to deeply equal { 'faceMatches.deleted': 40, …(4) }`.
- **The 7 unit passes and 4 integration passes are by construction**, and are
  named: the allowed-transition arms of U2, the plan's determinism arm, and the
  three "nothing moved" arrangement arms (another attendee untouched, the export
  deletes nothing, the organizer's ids intact) plus the retained-consent arm.
  They are load-bearing against a _wrong_ implementation (an over-broad
  deletion, or a deny-all validator), which is the failure class they exist for;
  the near-fix pass is what proves them satisfiable alongside the rest.
- `eslint` 0 errors / 0 warnings on the three files; `prettier --check` clean.

## Out of scope (recorded for the GREEN)

- The `cursor` continuation beyond the first queue page is unpinned (the shipped
  `parsePageQuery`/`buildCursorPage` are used by every other admin list).
- `PATCH`'s own `reason` gate is not pinned (execute's is); the body accepts it
  and I4 supplies one on every call.
- Rectification/consent-withdrawal execution is not pinned: the plan returns no
  steps and the route's behaviour for those types is the GREEN's to choose.
- The download endpoint that redeems `sig`/`exp` and decrements
  `downloadsRemaining` is later work; only the link's shape is pinned.
- An account-subject erasure's reuse of the OP-136 purge (GREEN note §4) is not
  pinned; the fixtures exercise attendee subjects.
