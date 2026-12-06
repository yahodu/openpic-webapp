# ADR-1020 — OP-150 DSR queue and counted execution (GREEN)

- Status: Accepted (GREEN implementation)
- Date: 2026-12-06
- Card: `t_1349bc1e` (GREEN of RED `t_30fd1a0b` / [ADR-1019](ADR-1019-op150-dsr-queue-and-counted-execution-red.md)),
  lane `7-Admin`, epic `Admin Compliance`
- Branch: `OP-150-task-admin-dsr-queue-counted-execution-red` (one squash carries
  the pins, ADR-1019, this record and the implementation; worktree
  `/root/openpic/openpic-webapp/.worktrees/t_30fd1a0b`)
- Number: **pool draw `1020`** from the `unallocated (future lanes)` pool
  (ADR-0300 §11 item 18; the `0300`–`0319` block is exhausted and the four
  `Next free` cells that mirror the pool read `1020` on this branch — `1019` is
  ADR-1019's). They advance `1020` → `1021`.
- **Consumers:** `apps/web/src/server/compliance/dsr-execution.ts` (the two pure
  rules, the signed export link and the executor),
  `apps/web/src/app/api/v1/admin/data-requests/route.ts` (queue),
  `apps/web/src/app/api/v1/admin/data-requests/[id]/route.ts` (status PATCH),
  `apps/web/src/app/api/v1/admin/data-requests/[id]/execute/route.ts` (counted
  run), `apps/web/src/app/api/v1/me/data-requests/[id]/route.ts` (the widened
  `export` field), `apps/web/src/server/audit/audit-log.ts`,
  `apps/web/src/server/admin/define-admin-mutation.ts`,
  `apps/web/src/server/http/route-registry.ts` and `docs/openapi.json`.

## Context

ADR-1019 pinned contract §9.8/§8.1 and named the three quiet failures: an
uncounted deletion, a double count after a crash, and a scope that escapes the
subject. Its D1–D8 are the behaviour; this record says where the behaviour lives
and what the GREEN had to decide that the pins do not state.

The 56 pins are untouched: no test, mock, fixture or factory is in this diff.

## Decision

**D1 — the plan and the transition rule stay pure.** `buildStepPlan` answers the
plan's `{step, collection}` rows, `notifications.deleted` only for a `user`
subject (an anonymous session owns no notification row) and `export.build` with
`collection: null` for access/portability. `validateStatusTransition` answers a
discriminated union; `rejected` is checked before the forward ladder so a
terminal `rejected` is `invalid_transition` even when a reason is supplied.

**D2 — one executor applies the plan to the subject's own refs.**
`executeDataRequest` runs inside the caller's transaction: deletes are filtered
by `subject.kind` plus the subject's id (`subject.userId` / `subject.attendeeSessionId`),
never by a tenant or event id, so an attendee's erasure cannot reach another
attendee's rows nor the organizer's `event_images`/`imageFaces`. `consents` are
never enumerated. `notifications` is deleted by `userId` for a user subject only.

**D3 — the storage step spends the reference counts captured before the
selfie rows go.** The executor reads the subject's selfie rows first and counts
`assetId -> refs`; the `storageObjects.deleted` step then deletes an asset whose
`refCount - refs <= 0` (counted) and otherwise `$inc`s the count down. A shared
asset survives at `refCount > 1` with the count decremented (I1).

**D4 — a marked step is skipped, and the marker is written after the work.**
Each step appends `{step, count, at}` in its own `$push`; a step already present
in `executionLog` is skipped before any delete, so a resumed run cannot double a
count (I2). Completion (`status: "completed"`, `completedAt`) and the outbox
event are written in the same transaction as the deletions, so an aborted run
leaves neither a completed request nor a half-counted log. The outbox row carries
the per-request `dedupeKey` `"<eventKey>:<requestId>"` (read before
the emit, because a duplicate-key abort would roll the run back), so a retried
execute announces once.

**D5 — the export is a stored asset plus a link minted at read time.**
Access/portability writes the manifest bytes through the `ObjectStorage` port
into `exports`, inserts the `media_assets` row of kind `export`, and stamps
`exportAssetId`; the subject's own §8.1 read then signs
`/api/v1/me/data-requests/{id}/export` on the app origin with the shipped media
HMAC scheme (`GET`, path, `exp`), a 15-minute lifetime and the contract's
`downloadsRemaining: 3` and `format: "json+media"` (I3).

**D6 — the three routes are one admin surface.** The list uses
`parsePageQuery`/`buildCursorPage` over `(slaDueAt, _id)` ascending; the PATCH
and the execute are `defineAdminMutation` declarations (`admin` label, one audit
row each, the request id as `target.id`). The PATCH's `reason` is optional —
only execute's is pinned — and both refusals reuse the shipped catalogue:
`422 validation_failed` with `fields[0].code = "invalid_status_transition"` or
`fields[0].path = "rejectionReason"`. Execute answers `202` after the steps are
appended, so the counts are observable in the answer and at the subject's read.

**D7 — the surface is declared.** The three routes are registered in
`ROUTE_REGISTRY` (`admin`/`admin`/`§9.8`, the two mutations reading a body),
`docs/openapi.json` is regenerated, and the target kind `data_request` is
appended to both `AdminMutationTarget` and `AuditTargetKind`.

**D8 — the OP-138 detail route's `export` is widened, not replaced.**
`z.null()` became `exportLinkSchema.nullable()` and the handler answers `null`
whenever `exportAssetId` is absent or its asset is gone, so OP-138's `I10` null
arm stays green.

## Evidence

Measured at the implementation head `f97e1e50` (this Evidence block is the only
code-free correction in the commit after it):

- focused unit `24 passed (24)`; focused integration `32 passed (32)`;
- full unit `241` files / `4339 passed | 3 skipped`; full integration `201` files
  / `2184 passed`;
- `tsc` exit 0, `eslint` 0, `prettier --check` clean.

The PR CI run for the merged head is recorded on the card.

## Consequences

- An erasure is provable: every collection it touched carries a count, the log
  survives a crash, and the subject can read the same numbers.
- An attendee's erasure can no longer blind matching for every other attendee,
  because the organizer's `imageFaces` are structurally absent from the plan.
- An export link is short-lived and capped, and the bytes are a real stored
  object, so the subject gets what the link promises.

## Residuals (handed to the next RED cycle, not implemented)

- An account-subject erasure does not yet call the OP-136 account purge; the
  GREEN note's §4 reuse is unpinned and the fixtures exercise attendee subjects.
- The download endpoint that redeems `sig`/`exp` and decrements
  `downloadsRemaining` is later work; only the link's shape is pinned.
- `?cursor=` continuation beyond the first queue page is unpinned; it is
  implemented with the shipped cursor helpers.
- If a run crashes **after** the `selfies.deleted` marker and **before** the
  `storageObjects.deleted` marker, the resume cannot rediscover which assets the
  erased selfie rows referenced and records `count: 0`. Closing that window
  needs the reference counts to persist on the request row, which no pin
  requires.
- Rectification, consent withdrawal, correction, restriction, objection,
  nomination and grievance requests plan nothing; the route's behaviour for
  them (an empty log, then completion) is the GREEN's choice, not a pinned one.

## Alternatives

- **Filtering the deletes by the request's `scope.tenantIds` as `ObjectId`s** —
  rejected by measurement: the stored rows carry `tenantId` as the hex string
  (OP-149's fixture rule), so an `ObjectId` scope matches nothing and every
  count reads 0 while the subject's rows survive.
- **Deferring the run past the response with `after()`** — rejected by ADR-1019
  §D4: every count in I1/I2 would be unobservable.
- **Minting the export link with the media signer** — rejected by measurement:
  its base URL is the fixed `https://pic.openpic.in` data plane, while §8.1's
  link here must resolve on the app origin (I3 asserts `http:`); the scheme is
  the same, only the host and path differ.
