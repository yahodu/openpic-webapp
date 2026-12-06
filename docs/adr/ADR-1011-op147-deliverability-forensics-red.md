# ADR-1011 — OP-147 deliverability forensics, suppressions and resend (RED)

- Status: Accepted (RED pin)
- Date: 2026-12-03
- Card: `t_cb18077f` (RED) → `t_f011bfab` (RED delta, decision `t_3ee6ac8e`) →
  `t_1006f479` (GREEN), lane `7-Admin`, epic `Admin Notifications`
- Branch: `OP-147-task-deliverability-forensics-red` (PR #1077, draft)
- Worktree: `/root/openpic/openpic-webapp/.worktrees/t_cb18077f`
- Number: **pool draw `1011`** from the `unallocated (future lanes)` pool
  (ADR-0300 §11 item 18; the `0300`–`0319` block is exhausted, `1010` is
  ADR-1010's). The four pool-mirror cells in `docs/adr/README.md` advance
  `1011` → `1012`.
- **Consumers:** `apps/web/src/test/unit/admin-dispatch-summary-rates.test.ts`,
  `apps/web/src/test/unit/admin-dispatch-filter.test.ts`,
  `apps/web/src/test/unit/admin-contact-hash-prefix.test.ts`,
  `apps/web/src/test/integration/admin-notification-dispatches.test.ts`,
  `apps/web/src/test/integration/admin-dispatch-index-usage.test.ts`,
  `apps/web/src/test/integration/admin-notification-resend.test.ts`,
  `apps/web/src/test/integration/admin-notification-suppressions.test.ts`,
  `apps/web/src/test/factories/dispatch-row.ts`,
  `apps/web/src/server/db/indexes.test.ts` (the tenant-scope exception list, §D3a),
  `apps/web/src/server/admin/dispatch-forensics.ts`,
  `apps/web/src/app/api/v1/admin/notification-dispatches/route.ts`,
  `apps/web/src/app/api/v1/admin/notification-dispatches/summary/route.ts`,
  `apps/web/src/app/api/v1/admin/notification-suppressions/route.ts`,
  `apps/web/src/app/api/v1/admin/notification-suppressions/[id]/route.ts`,
  `apps/web/src/app/api/v1/admin/notifications:resend/route.ts`

## Context

Contract §9.5 is the answer to the support question the whole dispatch ledger exists
for: _"why didn't my co-organizer get the invite?"_ — _"from MongoDB alone, without
opening a provider dashboard"_. Four sentences carry the risk:

- **`GET /admin/notification-dispatches`** — the ledger is _"the entire justification
  for persisting skips"_; `contactHashPrefix` is _"the first 6 chars of
  `contactHash` — enough to correlate, not enough to make the log a harvestable
  contact list"_; and `retainBody: false` types _"have no body stored here, ever"_.
- **`GET /admin/notification-dispatches/summary`** — _"sent/delivered/bounce/skip
  rates"_, per group and window.
- **`DELETE /admin/notification-suppressions/{id}`** — _"Deleting requires `reason`
  and is audited. Deleting a `hard_bounce` suppression is permitted but flagged in
  the response as `{ "warning": … }`."_
- **`POST /admin/notifications:resend`** — _"re-renders and re-dispatches. Creates a
  **new** dispatch row (the ledger is append-only) linked via `originalDispatchId`.
  Rate-limited 20 / hour / admin."_

OP-146 landed the admin notification catalogue, OP-143 the admin machinery (§9.1
`admin` label, reason gate, audit writer, `defineAdminMutation`), OP-137 the
first-party suppressions and the canonical `contactHash`. **No module under
`/admin/notification-dispatches`, `/admin/notification-suppressions` or
`/admin/notifications:resend` exists**, and the three indexes §19.5 names
(`{userId, queuedAt}`, `{typeKey, channel, queuedAt}` and `{skipReason, queuedAt}`)
are **not** in `INDEX_SPECS` — the ledger currently carries only the tenant dedupe
unique index, its TTL and the deferred-release sweep. This record pins the RED half;
it creates no production module and changes no production file.

## Decision

**D1 — one pure module carries the arithmetic and the filter:
`server/admin/dispatch-forensics.ts`.** Three exports, each with its own consumer:

- `dispatchSummaryRates(counts)` → `{sent, delivered, bounce, skip}`. **The
  denominator is every row in the bucket** (queued and failed included) and every
  rate is rounded **half-up to four decimals**. A rate over sends only would always
  read `1.0` and answer nothing; a fixed precision is what makes two days
  comparable at all.
- `buildDispatchFilter(params)` → a Mongo filter keyed only on
  `DISPATCH_FILTER_FIELDS` — the seven **filterable** fields `userId`, `typeKey`,
  `channel`, `status`, `skipReason`, `eventId`, `queuedAt`. The name says what the
  list is: a filter set, not an index key set. The capacity bound is the separate
  sentence — _a forensics query leads with `userId`, `typeKey` or `skipReason`.
  `channel` is usable only with `typeKey`. `status`, `eventId` and the `queuedAt`
  window narrow an already-led read and are never a lead. A query with none of the
  three leads is a collection scan and is not a supported capacity path._
  `userId`/`eventId` are parsed into `ObjectId`; `from`/`to` become an inclusive
  `queuedAt` range; `status` and `skipReason` are the closed §9.5 sets; a blank value
  and an unknown parameter are **ignored**, never carried into the filter. A
  `skipReason` query implies no `status`: quiet-hours deferral stores
  `status: "deferred"` (not `"skipped"`), so an implied `status: "skipped"` would
  hide every deferred row and silently answer the wrong question.
- `contactHashPrefix(hash)` → six characters, taken **after** a leading `sha256:`
  scheme. A dispatch row stores the bare digest while a suppression row stores
  `"sha256:" + digest` (§19.6), so a prefix read off the raw column would be
  `"sha25"` on every suppression row — six characters naming the algorithm and
  nothing else.

**D2 — a malformed filter input is a `422`, not an empty answer.** A one-character
`userId` that quietly answers `[]` reads to a support operator as "no dispatch was
ever attempted". Every unusable value is `422 validation_failed` with
`details.fields: [<name>]`, the §0.6 envelope with the six-key failure contract.

**D3 — the three indexes are part of the contract, proved by the planner.** The
suite declares nothing itself: it calls the shipped `ensureIndexes` and then asks
the database with `explain("executionStats")` on the exact filter the route builds.
`dispatches_user_queued_at` (`{userId:1, queuedAt:-1}`),
`dispatches_type_channel_queued_at` (`{typeKey:1, channel:1, queuedAt:-1}`) and
`dispatches_skip_reason_queued_at` (`{skipReason:1, queuedAt:-1}` with
`partialFilterExpression: { skipReason: { $gt: "" } })` must appear as an
`IXSCAN`, with no `COLLSCAN` in the **winning** plan. `totalDocsExamined` must equal
the number of matching rows — 1, 40, 40 and 30 in a seeded corpus of 2 071. The last
two are the reason-first arms: `skipReason=suppressed` alone examines all 40
`suppressed` rows, and the same query with the analytics window examines only the 30
in-window ones, because the `queuedAt` suffix turns the window into an index range.
**The predicate was measured, not assumed.** Four shapes were run at the RED head
(`96488974`) with only the `partialFilterExpression` changing.
`{ skipReason: { $type: "string" } }` and `{ status: "skipped" }` each leave both skip
arms on a `COLLSCAN` (`expected [] to include 'dispatches_skip_reason_queued_at'`).
`{ skipReason: { $exists: true } }` and `{ skipReason: { $gt: "" } }` each answer all four
arms from the index (`docsExamined` 1 / 40 / 40 / 30). The adopted shape is
`{ skipReason: { $gt: "" } }` — a non-empty `skipReason`, i.e. exactly the recorded skips:
a 19-document probe keeps **0 of 12** stored `skipReason: null` entries under `$gt: ""`
against **12 of 12** under `$exists`, so `$exists` indexes the collection while `$gt: ""`
indexes the skips. `$gt: ""` excludes only the empty string, which is not a §9.5
`skipReason` value, is stored by no writer, and is never carried into the filter (a blank
parameter is ignored); an equality on a §9.5 reason implies `$gt: ""`, which is why the
planner accepts it. Quiet-hours deferral stores `status: "deferred"`, not `"skipped"`, so a
partial index on `status: "skipped"` would be the wrong shape — it would exclude exactly
the rows a reason-first skip audit asks for. Rejected plans are deliberately not walked:
Mongo routinely lists a `COLLSCAN` there that it never ran.

**D3a — the three indexes are documented tenant-scope exceptions, and the exception
list is owned by the TEST.** `dispatches` is a `TENANT_SCOPED_COLLECTIONS` member,
and `indexes.test.ts` U1 requires every compound index on such a collection to lead
with `tenantId` unless the name is in `DOCUMENTED_TENANT_SCOPE_EXCEPTIONS`. None of
the three §19.5 shapes can lead with `tenantId`: the admin read is **cross-tenant by
contract** (the support question names a user, and `userId` is a global identity),
the skip question is reason-first ("every suppressed skip", so the index must lead
with `skipReason`), and §19.5 mandates all three key orders. A tenant-led
alternative therefore cannot serve the queries the route must answer, and the
explain pins (`totalDocsExamined` 1, 40, 40 and 30 over 2 071 rows) would fail on
one. So the RED side of this lane adds all three names to that list, with the
rationale beside them; the GREEN declares the three specs in `INDEX_SPECS`. This
follows ADR-0781 ("adding a second exception is a test-author change"): the lint's
literal belongs to the test, so only the test can grant an exemption. The underlying
tension — §21's P3 "every tenant-scoped compound index leads with `tenantId`" versus
§19.5's three cross-tenant admin indexes — is resolved in favour of §19.5 for these
three names and recorded here.

**D4 — the list projects six characters and never the copy.** `contactHashPrefix`
and no `contactHash`; no `subject`/`body` on any row; `page` from the shared
`?limit=`/`?cursor=` codec (§0.8); newest-first on `queuedAt`. **Two** cases pin the
copy's absence, because they fail for different reasons: one seeds an OTP row
(`retainBody: false`) _with_ a stored body and a code, and one seeds a non-OTP row
that genuinely stores its copy plus a code-shaped string. The first pins rule 6; the
second pins the projection itself, which a route that only special-cased OTP rows
would fail.

**D5 — the summary response is `{from, to, groupBy, total, counts, rates,
buckets}`.** `from`/`to` echo the query; `buckets` are sorted by `key` ascending and
carry the same `counts`/`rates` shape as the whole window; `groupBy` defaults to
`typeKey`. With `groupBy=skipReason` only `status: "skipped"` rows form buckets,
while the other rows still count in `total`/`counts` — the rates are shares of every
attempt, so dropping them would silently change what the same field means.

**D6 — a resend is a new row holding the current copy.** The new document copies the
original's scope (`userId`, `tenantId`, `eventId`, `typeKey`, `channelGroup`,
`channel`) and its `contactHash`, carries the **current** template's rendered copy
and `templateVersion` (the suite seeds version 7 over a version-1 row),
`status: "sent"`, the memory outbox's `providerRef`, and — crucially —
`dedupeKey: null`. The ledger's unique index is `{tenantId, dedupeKey}`, so copying
the original's key would turn every resend into an `E11000`. The original is
asserted `toEqual` its own pre-image after the call, and carries no
`originalDispatchId`.

**D7 — OTP is not resendable, the cap is per admin, and the removal is a removal.**
An `auth.otp.*` dispatch answers `422 validation_failed` (Appendix A.8 carries no
resend-specific code, and this lane must not widen the contract surface) and writes
nothing. The 21st resend in an hour answers `429 rate_limited` with `Retry-After`
and writes nothing; a second admin is unaffected. `DELETE` removes the suppression
row (a row merely flagged would not stop the next send), answers the contract's exact
warning sentence for `hard_bounce`, and writes exactly one `auditLogs` row through
`defineAdminMutation` with `actor.kind: "admin"` and the operator's `reason`.

**D7a — the burst runs at an anchored instant.** Both 20/hour cases freeze `Date`
(`vi.useFakeTimers({ toFake: ["Date"] })` plus `vi.setSystemTime`) for the whole
burst and restore the real clock in `afterEach`. The limiter is a fixed window keyed
on `Date.now()`, so a real clock can roll the window between the 20th and the 21st
call: a correct limiter would then answer `200` and this pin would red for a reason
that has nothing to do with the contract. Freezing makes the 21st denial a fact of
the window, not a race.

**D8 — both mutations name their audit target with a new kind, and neither snapshot
carries the copy or the digest.** `AdminMutationTarget.kind` is a closed union with
no dispatch or suppression member, so this RED pins two additions the GREEN must
make: `notification_dispatch` (the resend's **new** row — the durable fact the call
created, matching the invitation precedent) and `notification_suppression` (the
removed row). The rows are pinned in full:

- resend → `admin.notification.resend`, target `{notification_dispatch, <new id>}`,
  `actor {kind: "admin", id}`, the operator's `reason`, `before: {}` (an append-only
  call changes no existing document) and an `after` naming only ledger facts
  (`typeKey`, `channel`, `status`, `originalDispatchId`).
- delete → `admin.notification_suppression.deleted`, target
  `{notification_suppression, id}`, the operator's `reason`, a `before` carrying the
  removed row's own facts (`channel`, `reason`, `scope`) and `after: {}`.

Neither snapshot may carry the rendered `subject`/`body` (an OTP body in
`auditLogs` would outlive the dispatch's own 180-day TTL and reach a reader §0.15
protects), and the digest never appears: the shared redactor replaces a
`contactHash` value. Both cases assert the raw 64-hex digest and the rendered copy
are absent from the serialized row.

**D9 — every surface also pins the missing second factor, and the summary pins its
own refusals and its empty window.** The two 2FA arms the §9.1 `admin` label owes
(`403 admin_2fa_required`, an admin account with `twoFactor: false`) are pinned per
surface — list, summary, suppression list, suppression delete and resend — because
OP-144/145/146 each pin theirs and §9.1 allows no exception. The summary route also
refuses its own inputs (`groupBy` outside `typeKey|channel|skipReason`, a malformed
`from`) with `422 validation_failed` naming the field, and answers a window with no
rows with `total: 0`, all-zero `counts`/`rates` and `buckets: []` — an admin who
sees an empty object cannot tell "no dispatches" from "the query broke".

## Measured RED

Measured on this branch at `8e5b1294` with the `t_f011bfab` delta applied (base
`origin/main` `a81061ef`, release 1.99.0). Stubs at the six module paths (one pure
module, five route modules) give
`npx tsc -p apps/web/tsconfig.json --noEmit` **exit 0**, and assertion-level
failures only:

- unit `17 failed, 3 passed (20)` in the two other OP-147 unit specs. The three
  passes are the by-construction boundary arms of a degenerate stub — a zero-count
  window answers zeros, a blank query answers an empty filter, a `null` hash answers
  `null` — and every arithmetic and parsing arm reds at `expected +0 to be 0.1`,
  `expected {} to deeply equal { userId: ObjectId(...), typeKey: 'collab.invite.sent' }`
  or `expected null to be 'a3f9e1'`. The filter spec itself passes `13 passed (13)`
  against that stub, which is how the rename and the new skip-reason arm are proven
  satisfiable by a correct implementation.
- `indexes.test.ts` `2 failed, 17 passed (19)`. The two failures are
  `expected [ 'event_images_event_asset_unique' ] to deeply equal [ …(4) ]` (the
  registry declares one violating compound index, the test-owned exception list now
  names four) and `documented exception 'dispatches_user_queued_at' is not declared
in INDEX_SPECS`. The second case walks the exception list and stops at the first
  undeclared name, so **three** absent names still produce **two** failing cases and
  the total stays 19 — the per-name count the delta card predicted (3 failed / 16
  passed) is not reachable without adding cases. Declaring the three specs in
  `INDEX_SPECS` is exactly what closes both.
- integration `51 failed (51)` across the four files (22 + 12 + 13 + 4), every one at
  a status or plan assertion: `expected 501 to be 200/401/403/404/422`, `resend 1 of
the allowed 20: expected 501 to be 200`, and all four plan arms at
  `expected [] to include '<index>'` — the two §9.5 names and both
  `dispatches_skip_reason_queued_at` arms. The file was 2 cases at the previous head
  and is 4 now, which is why the total moves 49 → 51.

**Planner probe (the reason the predicate is not `$type`).** Declaring the three specs
in a throwaway probe of `indexes.ts` (reverted; the file is untouched in this diff)
turned the same file into `2 passed, 2 failed (4)`: the two existing arms passed
(`docsExamined` 1 and 40) and both skip arms still answered `COLLSCAN`
(`expected [] to include 'dispatches_skip_reason_queued_at'`) with
`{ skipReason: { $type: "string" } }` as the partial predicate. Changing **only**
the predicate to `{ skipReason: { $exists: true } }` made it `4 passed (4)` with
`docsExamined` 1, 40, 40 and 30. The review then measured
`{ skipReason: { $gt: "" } }` at this same head: also `4 passed (4)` with
`docsExamined` 1, 40, 40 and 30, and 0 of 12 stored `skipReason: null` rows in the
index against 12 of 12 for `$exists`, so the GREEN declares that narrower shape
(§D3, assumption 9). No pin discriminates the predicate, so the RED pack is unchanged.

The honest RED (stubs deleted) is `Cannot find package '@/…'` on the seven suites
plus `TS2307` on the nine route/module imports (five route modules and four imports
of `server/admin/dispatch-forensics`). The stubs were deleted and `git status
--short` holds only the three specs this delta touches, the design-doc row and this
record. `prettier --check` is clean, `eslint` exits 0 on the three specs, and the
five ADR guard suites pass (`226 passed`).

## Measured GREEN

The GREEN ships on this branch as `07d1d81d` (the §9.5 surface), `c8d68037` (this
record in place, §19.5, and the one docblock line the ruling authorised) and
`87dada0a` (the registry's OpenAPI drift gate); `00bfbbec` then collapses the
resend's retention arithmetic (behaviour-identical, resend spec re-run green). At
that head `tsc` exits 0, `prettier` is clean, unit is `236` files / `4258` passed /
`3` skipped, and integration is `192` files / `2096` passed — the whole pack green:
`dispatches` 22, `index-usage` 4 (on the ruled `{ skipReason: { $gt: "" } }`),
`suppressions` 13, `resend` 12.

Three arms in the RED pack could not be passed by any honest route: they are
test-side defects, corrected by the RED-fix card `t_9d66db15` at `acc1faac`
(`+37/−9`, two spec files, assertion counts unchanged at `48/48` and `49/49`) and
carried into this branch. The three defects, for the record:

1. **The audit arm forbade the fingerprints §9.1 requires.**
   `admin-notification-suppressions.test.ts:276` scanned the whole stored row with
   `/\b[0-9a-f]{64}\b/`, while `admin-define-mutation.test.ts:227-228` pins
   `actor.ipHash` / `actor.uaHash` as `^[a-f0-9]{64}$` — two salted SHA-256
   digests that `adminAuditActor` (`audit-log.ts:153`) writes into every admin
   row (ADR-1006 §D3). One row cannot satisfy both. Corrected by keeping the
   `not.toContain(DIGEST)` arm and scoping the 64-hex scan to `before`/`after`.
2. **Two 403 arms counted the sign-in's own OTP send.**
   `admin-notification-resend.test.ts:497` and `:514` sign in inside the case
   (`app.signIn`, `signInPlatformAdmin`), and the email-OTP sign-in writes one
   `notificationDispatches` row (`auth.otp.email.requested`), so the count was 2
   where 1 was expected. The route answers the right `403`. Corrected by clearing
   the ledger after the in-case sign-in, so the literal `1` still holds.
3. **Both 20/hour bursts froze the clock after the session was minted.**
   `admin-notification-resend.test.ts:412` and `:446` called
   `vi.setSystemTime(2027-03-01)` after `signInPlatformAdmin`, but the session was
   minted at the real instant with `expiresIn: getSessionTtlSeconds()`
   (`auth/index.ts:208`, seven days), so the first burst call was
   `401 authentication_required` — no route can accept an expired session.
   `:443`'s literal `21` also missed the sign-in's OTP row (22). Corrected by
   minting the session inside the frozen window and asserting
   `beforeDenial === rowsBeforeBurst + 20`.

## Assumptions and open questions (for the GREEN and the reviewer)

1. **The resend happy path is pinned against a variable-free template.** The shipped
   copy interpolates `{{actionUrl}}`, which a dispatch row does not store, so
   re-rendering link-bearing copy needs a payload source this lane does not have.
   Where that value would come from — the event, a re-minted token, or a refusal
   instead of a re-render — is an **open product question**, not a test detail.
2. **A new 422 code was deliberately not invented.** The OTP refusal reuses
   `validation_failed`; Appendix A.8 would spell a dedicated code only after a
   contract edit, which this lane does not make.
3. **`DELETE` is a hard removal.** The schema's `expiresAt` would also stop a send,
   but the warning sentence tells the operator that mail may now be delivered, which
   is only true of a row that is gone.
4. **MSW carries nothing here.** No external HTTP is involved (the transport is the
   memory adapter), so the "MSW" half of the card's test list has no handler to
   write; the integration project is Mongo-backed as usual.
5. **The `notifications:resend` folder name was verified against Next 15.5.29.**
   `getNamedRouteRegex("/api/v1/admin/notifications:resend")` escapes the colon and
   matches only the literal path, so the folder is a static segment and not a
   dynamic parameter.
6. **Summary cases exist beyond the card's six bullets** (`groupBy=channel`,
   `groupBy=skipReason`, the zeroed window, the `groupBy` refusal and the malformed
   `from` refusal), because a shipped route with no pin would otherwise be unowned.
   They pin the same response and refusal shapes, not a new contract.
7. **The audit snapshot shapes are a pinned design choice, not a contract
   sentence.** §9.1 requires one audit row carrying a `reason`; it does not dictate
   `before`/`after`. This lane pins an empty `before` and a ledger-facts `after` for
   a resend, and the removed row's facts with an empty `after` for a delete. A
   full-row snapshot would be defensible too, but it would copy the rendered body
   into `auditLogs`, where it outlives the dispatch's own TTL — so the narrower
   shape is the one pinned (§0.15, §D8).
8. **The factory defaults now mirror `dispatchBase`.** `status: "queued"`,
   `attempts: 0`, a fresh `tenantId`, `expireAt = queuedAt + 180 days`, and
   `originalDispatchId`/`digestBucketId` absent unless a case overrides them — the
   fields the fan-out writes only on a redelivery or a digest-flush failure. No case
   asserts a default; every case that cares states its override.
9. **The skip index's partial predicate is `{ skipReason: { $gt: "" } }`, and that is a
   measurement, not a preference.** `{ skipReason: { $type: "string" } }` and
   `{ status: "skipped" }` were each measured: both skip arms answer `COLLSCAN`, so a
   GREEN that declares either leaves them red. `{ skipReason: { $exists: true } }` and
   `{ skipReason: { $gt: "" } }` each answer all four arms (`docsExamined` 1 / 40 / 40 /
   30); the narrower one is adopted because the ledger stores `skipReason: null` on every
   non-skipped row, so `$exists` keeps 12 of 12 null rows in the index against 0 of 12 for
   `$gt: ""`. The GREEN must declare `$gt: ""`; `$type` leaves both skip arms red and
   `$exists` leaves the index collection-sized. This corrects the earlier claim that no
   narrower planner-accepted predicate existed — the probe at the RED head falsified it.
10. **The exception-list case reports one failure, not one per absent name.** The
    delta adds a third name to `DOCUMENTED_TENANT_SCOPE_EXCEPTIONS`, and the U1 walk
    still stops at the first undeclared name, so `indexes.test.ts` is `2 failed / 17
   passed (19)` rather than the card's predicted `3 failed / 16 passed (19)`.
    Splitting the walk into per-name cases would raise the total to 22 without pinning
    anything new.
11. **`quiet_hours_deferred` is a documented `skipReason` value the writer never
    stores.** The shipped deferral path writes `status: "deferred"` with
    `skipReason: null` (`fan-out.ts`'s `writeDeferred`), and `quiet_hours_deferred` is
    the resolve-channel _decision_ reason (`resolve-channel.ts`), so no production row
    carries that pair. §19.5 and §9.5 list the value in the `skipReason` enum and the
    delta card asks for the ten deferral rows, so the seed follows the documented
    contract; the rows are inert (no assertion counts them) and the unit case pins the
    builder's output shape, not the writer. The doc/writer gap is real and belongs to
    whoever owns §19.5, not to this pin pack. The `deferred` status is likewise absent
    from §19.5's six-value status list while the fan-out writes it.
12. **The plan arms pin the lead and the window, not partial-ness.** A GREEN that
    declared `{skipReason:1, queuedAt:-1}` with no `partialFilterExpression` would
    also answer 40/30; only `$type: "string"` and `status: "skipped"` are excluded by
    measurement. The predicate is therefore a design requirement stated in §D3, not a
    pinned fact — the card asked for the two explain arms and no spec-shape pin in
    `indexes.test.ts`.

## Out of scope

- The admin UI (later cards of this epic) — this lane is the HTTP surface only.
- Suppression creation (provider receipts and the unsubscribe route own it; OP-137).
- Redelivery of a `failed` dispatch (OP-96's retry sweep owns it).

## Review outcome — APPROVED WITH FINDINGS (round 3, execution lens)

Reviewed PR #1077 at head `ff692748` (squash `9ec8c0ce`, tree `a637d423`) in review card `t_9dac57c4`.
Every figure below was re-measured on the tree this section lands on (`e648f269`), not transcribed from
the review card:

- `vitest run --project unit`: 238 files, 4265 passed, 3 skipped;
- `vitest run --project integration`: 196 files, 2122 passed;
- `tsc -p apps/web/tsconfig.json --noEmit` exit 0; `prettier --check .` clean;
- `eslint`: 0 errors and the same 4 pre-existing `security/*` warnings as `96488974`, at shifted lines —
  `indexes.ts:1061`/`:1082` and `route-registry.ts:1296`/`:1357` here, `:1026`/`:1047` and `:1246`/`:1307`
  at the baseline, proved with `git show 96488974:<path> | eslint --stdin --stdin-filename <path>`;
- the `adr-*` guard family: 12 files, 481 passed; `adr-numbering` alone 29/29;
- §9.1 gate G1–G7 PASS on `ff692748`; G7 swept the _added_ ADR only (`git`-added file list), because a
  stacked lane's head necessarily contains its base's records.

The card's review-head figures — unit 236 files / 4258 passed / 3 skipped, integration 192 files / 2096
passed — are stale against this base rather than contradicted: `7397774d` (OP-148) landed after the
review and adds exactly two unit specs (7 cases) and four integration specs (26 cases, each set run on
its own here) while changing no existing spec file, and 236 + 2 = 238, 4258 + 7 = 4265, 192 + 4 = 196,
2096 + 26 = 2122.

The three test-side corrections under review landed as `acc1faac` (card `t_9d66db15`); §Measured GREEN
above cites them. Nothing in §D1–§D9 is retracted, and the trunk still carries the decision: `INDEX_SPECS`
declares all three §D3 shapes (the skip index's `partialFilterExpression: { skipReason: { $gt: "" } }`
included), `buildDispatchFilter` still ignores a blank `from`/`to` and admits only the seven filterable
fields, and `dispatchSummaryRates` still divides by every row of its bucket.

Findings raised by the review, beyond the pinned §9.5 criteria and routed to their own card rather than
bounced: a rejected transport send leaves no ledger row (the append-only ledger cannot answer "why didn't
they get it" for a failed resend, and the send runs inside the transaction — `send` at `:140` precedes
`insertOne` at `:176` inside `defineAdminMutation`'s `withTransaction`); the summary aggregates an
unbounded window when `from`/`to` are omitted (`$match` at `:110` with no `$limit`); `queuedAt` is
dereferenced at `notification-dispatches/route.ts:164` where its siblings degrade to `null`; the
cross-tenant `userId` read is by §D3a's documented tenant-scope exception. The follow-up lane's own
record will document what followed — this section does not name its ADR number, which may renumber while
its PR is open.
