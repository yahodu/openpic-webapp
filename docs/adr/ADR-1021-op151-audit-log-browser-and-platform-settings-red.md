# ADR-1021 — OP-151 audit log browser and platform settings management (RED)

- Status: Accepted (RED pin)
- Date: 2026-12-06
- Card: `t_352ca525` (RED) → `t_979d7fdf` (GREEN), lane `7-Admin`, epic `Admin Ops`
- Branch: `wt/t_352ca525` (worktree `/root/openpic/openpic-webapp/.worktrees/t_352ca525`)
- Number: **pool draw `1021`** from the `unallocated (future lanes)` pool
  (ADR-0300 §11 item 18; the `0300`–`0319` block is exhausted and `1019`/`1020`
  are ADR-1019/ADR-1020's). At this base the four pool-mirror cells read
  `1021`; they advance to `1022`, no cell is lowered.
- **Consumers:** `apps/web/src/test/unit/platform-settings-patch.test.ts` (23
  cases), `apps/web/src/test/integration/admin-platform-settings.test.ts` (10
  cases), `apps/web/src/test/integration/admin-audit-logs.test.ts` (10 cases),
  `apps/web/src/test/integration/admin-audit-log-registry.test.ts` (3 cases),
  `apps/web/src/test/factories/audit-log.ts` and
  `apps/web/e2e/admin-platform-settings.spec.ts` (1 journey). The modules the
  GREEN owes: `apps/web/src/server/admin/platform-settings-patch.ts`,
  `apps/web/src/app/api/v1/admin/settings/route.ts`,
  `apps/web/src/app/api/v1/admin/audit-logs/route.ts`, the `setting_out_of_range`
  code (contracts enum + server catalogue), the `§9.9`/`§9.10` entries in
  `apps/web/src/server/http/route-registry.ts` and the regenerated
  `docs/openapi.json`.
- References: contract §9.9, §9.10, §9.1, §0.6, §0.8, §0.10, §7.2, Appendix A.2,
  Appendix A.3; schema §20.2, §20.4, §22
- Amends: none. Changes no production file, no contract document and no schema.

## Context

Two sentences of the contract carry this lane, and both are about _what must not
happen_.

§9.9: _"Read-only. No write, update or delete endpoint exists, by design.
Retention 400 days (TTL), exceeding a full audit year."_ An audit ledger that a
code path can rewrite is not evidence. The realistic failure is not a malicious
handler — it is a `DELETE /admin/audit-logs/{id}` added later for a cleanup
ticket. Prose cannot stop that; a registry + tree gate can.

§9.10: _"Validation guards: `gracePeriodDays` 1–60; `reminderDays` strictly
increasing and all `< gracePeriodDays`; `leaseMinutes` 1–60;
`pollIntervalSeconds` 10–300. `422 setting_out_of_range` otherwise."_ That is a
rule about a **combination**, not about fields. `gracePeriodDays: 10` is legal on
its own; `reminderDays: [1, 5, 7, 11, 13]` is legal on its own; together they
schedule reminders on day 11 and 13 of a 10-day grace window. A route that
validates the request body field-by-field can never see that, so the patch has to
be deep-merged into the stored document and the **whole** document validated
afterwards.

Three further properties are only observable at the boundary:

- **concurrent edits.** §9.10 makes `If-Match` required: a missing header is
  `428 precondition_required`, a stale one `412 etag_mismatch` with
  `details.currentETag`, and neither writes. The tag is derived from the
  document's `updatedAt`, so a patch that could set `updatedAt` would defeat it.
- **the next read.** The settings read path is cached (OP-82, ADR-0007), so a
  write that only updates the row leaves every consumer — and the handling
  process — serving the old number for up to the TTL. The user story is
  "tunables change without deploys"; a write nobody sees is not a tunable change.
- **the badge.** `notifications.pollIntervalSeconds` is what every client polls
  on (§7.2), so it is the setting whose effect a client can observe immediately.

## Decision

**D1 — the patch is deep-merged, then the whole document is validated.** The pure
`mergePlatformSettingsPatch(current, patch)` merges into the stored document
(recursing into plain objects, replacing arrays wholesale) and validates the
result against the shipped `platformSettingsSchema` plus `validateReminderDays`.
It answers `{ok: true, values}` or `{ok: false, error}` where `error.code` is
`setting_out_of_range` (with `{key, min, max}` for a bounded scalar — Appendix
A.2's documented details — or the shipped
`{key: "dunning.reminderDays", index, day, problem}` for a schedule) or
`validation_failed` (Appendix A.2's `{fields: [{path, code, message}]}`).

**D2 — the audit stamps are not patchable.** `_id`, `updatedAt` and
`updatedByUserId` are refused with `validation_failed` naming the path: the route
stamps them, and the ETag is derived from `updatedAt` (D3), so letting a client
write either would let it forge a precondition.

**D3 — the ETag is the document's `updatedAt` in epoch milliseconds.**
`platformSettingsETag(updatedAt)` returns the strong tag `"<ms>"` through the
shipped `strongETag`, which is the tag the `GET` publishes and the tag the
`PATCH` compares with `ifMatchSatisfied` (the strong comparison RFC 7232
requires, §0.10).

**D4 — an unknown key is refused, not stripped.** Zod's default behaviour strips
an unknown key, so a typo such as `maxChargeRetrys` would answer `200` having
changed nothing. The patch refuses it (`validation_failed`, path-named), because
"the write succeeded and the value did not move" is the failure an operator
cannot see.

**D5 — `GET /admin/settings` seeds the singleton once.** Schema §20.4's read path
degrades to the documented defaults with a _fabricated_ `updatedAt`, so a client
that read a tag from it would always present a stale one. The admin read
therefore runs the create-only `seedPlatformSettings` when the document is
absent. This is also what makes E1 possible: the e2e environment has no settings
seed and Playwright holds no database handle.

**D6 — an accepted `PATCH` invalidates the read cache.** The write stamps
`updatedAt` and `updatedByUserId = <acting admin id>`, writes one `auditLogs` row
through `defineAdminMutation` (`action: "admin.settings.updated"`,
`target: {kind: "pipeline", id: "settings"}`, `before`/`after` carrying the
changed dotted keys and the reason), and calls `invalidatePlatformSettings()`, so
the very next read in the handling process answers the new value. §9.10's
cross-instance propagation relies on the TTL plus this invalidation on the
handling instance; the TTL half is not pinned (it is timing, not behaviour).

**D7 — §9.9 is guarded twice, because either half alone is escapable.** The
registry half pins one `/api/v1/admin/audit-logs` registration with `["GET"]`,
`admin`/`admin`/`§9.9`, and refuses any audit-log registration that names a
mutating method. The tree half reads every `route.ts` under the app directory and
requires that no audit-log path exports `POST`/`PUT`/`PATCH`/`DELETE`. The
shipped `route-registry-conformance.test.ts` closes the loop by failing when a
route file and the registry disagree, so a mutating handler cannot ship
undeclared.

**D8 — the reader pages the shared §0.8 cursor newest-first.** Rows are sorted
`{at: -1, _id: -1}` (both documented index shapes end in `at:-1`), filtered by
`tenantId`, `actor.id`, `action`, `target.kind`+`target.id` and an inclusive
`from`/`to` window on `at`, with `parsePageQuery`/`buildCursorPage` doing the
paging. `_id` is never served (§0.15); an unparseable cursor is `400
invalid_cursor`.

**D9 — E1 proves the cache drop end to end.** The e2e warms the badge, patches
`notifications.pollIntervalSeconds`, and asserts the _next_ poll answers the new
interval. A write that skips D6 leaves the badge on the old number until the TTL
and reds the journey.

## Assumptions (resolved unilaterally, flagged for the GREEN)

- **"Checkout grace computation" is the settings read + `computeGraceEndsAt`.**
  No checkout route computes a grace window from settings today:
  `POST /tenants/{t}/billing/checkout` stores `gracePeriodEndsAt: null` and the
  window opens when a charge fails, through
  `computeGraceEndsAt(failedAt, settings)` in the webhook projection. I4 therefore
  pins the pair the billing flow actually runs (`getPlatformSettings` →
  `computeGraceEndsAt`) instead of a route that does not exist. The patched value
  is 21 days, chosen so the stored schedule `[1, 5, 7, 11, 13]` stays legal —
  a 7-day grace would trip D1's own combination rule.
- **`target.kind` for a settings row is `pipeline`.** §20.2's target union has no
  `settings` member, and the audit row must name a durable fact; the settings
  singleton is the platform's operational configuration, which is what the
  `pipeline` kind already means. Appending a `settings` kind is the alternative;
  neither is pinned beyond the one row I4 reads, so the GREEN may choose — but it
  must choose _one_, because I4 asserts the row it writes.
- **`from`/`to` are inclusive** (`$gte`/`$lte`), matching the shipped
  `buildDispatchFilter` window on `queuedAt` rather than inventing a half-open
  window for this endpoint alone.
- **The audit read is newest-first.** §9.9 names no order; both documented index
  shapes end in `at:-1` and every other admin ledger read sorts newest-first.
- **The row's TTL stamp is not pinned.** Whether the reader also serves
  `expireAt` is the GREEN's choice; only `_id` is forbidden (§0.15).
- **A `GET`-side seed writes one document.** I0 pins "exactly one singleton after
  the first read" and "the same tag on the second read", so a `GET` that seeded on
  every call would red. The seed is the shipped create-only one.
- **`setting_out_of_range` does not exist in the catalogue on this branch.**
  Appendix A.2 documents the code and its `{key, min, max}` details, but
  `packages/contracts`' client-facing enum and `@/server/http/catalog.ts` carry no
  entry, so a route that threw it today would answer `500`. The GREEN owes the
  append-only code plus its transport row; I1 pins the wire result rather than
  the plumbing.

## Measurement

- **Honest RED at the cut** (`c4cb917f` + this diff): the unit suite fails with
  `Cannot find package '@/server/admin/platform-settings-patch'`; both
  route-importing integration suites fail the same way on
  `@/app/api/v1/admin/{settings,audit-logs}/route`; `tsc` reports exactly three
  `TS2307`, one per missing module. The registry suite loads and fails on its two
  driving arms — `expected [] to have a length of 1` and
  `expected [ '/api/v1/test-support/audit-logs' ] to include
'/api/v1/admin/audit-logs'` — while its third arm (no mutating audit-log
  registration) passes **by construction**, which is the absence it locks.
- **Satisfiability proved with a throwaway near-fix**, all deleted before handoff
  (`git status --short` holds only the six new test files): the pure module plus
  one route each. Unit `23 passed (23)`; focused integration `21 passed | 2
failed (23)`, where the two failures are exactly the GREEN obligations —
  `expected [] to have a length of 1` (no `§9.9` registry entry) and
  `expected 'validation_failed' to be 'setting_out_of_range'` with identical
  `{key, min, max}` details (no catalogue code). `tsc` exit 0 with the stubs.
- **`prettier --check` clean** on the six new files; `eslint` 0 errors (two
  accepted `security/detect-non-literal-fs-filename` warnings on the tree scan,
  the class every tree-reading spec already carries).
- **The Playwright journey is discoverable but not executable** on a RED branch:
  `next build` typechecks the project, so a graph missing three modules cannot
  produce the standalone server. `npx playwright test --list` resolves the one
  journey, and the GREEN's PR is where it runs (the OP-93/ADR-0306 rule).

## Out of scope (recorded for the GREEN)

- The `auditLogs` index shapes: schema §20.2 documents
  `{tenantId:1, at:-1}`, `{"actor.id":1, at:-1}`,
  `{"target.kind":1,"target.id":1, at:-1}` and `{action:1, at:-1}`, and only the
  TTL index exists in `INDEX_SPECS`. The GREEN owes them ("served by the
  documented indexes" in its note); pinning the definitions here would pin an
  implementation detail rather than a behaviour.
- The 400-day TTL arithmetic: `auditExpireAt` already ships and its writer is
  pinned by OP-101's pack; the audit fixtures derive `expireAt` through it rather
  than restating 400 days.
- A patch that changes `face.activeSpaceKey`: §9.6's promotion route owns that
  switch with a backfill-coverage guard, and pinning it here would create two
  writers for one switch.
- `PATCH`'s interaction with an absent singleton: `GET` seeds (D5), and I0 is the
  only case that starts from an empty collection.
- The cross-instance TTL propagation of D6: only the handling instance's
  invalidation is observable in a single-process test.
