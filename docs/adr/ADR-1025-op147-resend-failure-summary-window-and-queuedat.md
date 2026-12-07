# ADR-1025 — A failed resend is a ledger row, the summary window is closed, and a corrupt `queuedAt` degrades to `null` (RED)

- Status: Accepted (RED pin)
- Date: 2026-12-07
- Card: `t_437b77a8` (decision, orchestrator) → `t_742dba15` (TEST, RED by design) →
  `t_ee4a1086` (GREEN) → `t_24dab0f8` (review + land), lane `7-Admin`, epic
  `Admin Notifications`
- Branch: `OP-147-task-resend-failure-and-summary-window` (worktree
  `/root/openpic/openpic-webapp/.worktrees/OP-147-resend-failure-and-summary-window`)
- Number: **Consumes: `1025`** — a **pool draw**, because the OP-147 lane holds no
  reserved block and the `0300`–`0319` block is exhausted (ADR-0300 §11 item 18).
  At this base the four pool-mirror cells read `1025` (ADR-1024's draw had advanced
  them from `1024`); they advance to `1026`, and no cell is lowered.
- References: contract §9.5, schema §19.5, ADR-1011 (**D5**, **D6** amended below),
  ADR-1012, ADR-1024
- Amends: **ADR-1011 D5** (the summary's `from`/`to` echo names the _effective_
  boundary) and **ADR-1011 D6** (the resend row's `status` is `"sent"` on success
  and `"failed"` on a rejected send). ADR-1011 D1–D4/D7–D9, ADR-1012 and §19.5 are
  **unamended**, and the ADR-1011 file is not edited: this record carries the
  amendment.
- **Consumers:** `apps/web/src/test/integration/admin-notification-resend.test.ts`,
  `apps/web/src/test/integration/admin-notification-dispatches.test.ts`,
  `docs/API Contract.md`

## Context

The landing review of OP-147 (`t_9dac57c4`, PR #1077 → squash `9ec8c0ce`) routed
three findings that the shipped §9.5 surface answers wrongly or not at all. All
line references below are measured at that squash.

**F1/F4 — a rejected resend writes nothing.** `apps/web/src/app/api/v1/admin/notifications:resend/route.ts:140`
calls `getNotificationTransport().send(message)` with no `catch`, and the
`insertOne` is at `:176`. `defineAdminMutation`
(`apps/web/src/server/admin/define-admin-mutation.ts`) runs the whole `mutate`
inside `withTransaction`, so a rejected send aborts the transaction: the ledger
records nothing about the attempt and the operator reads a `500`. The failed
attempt is the one fact an audit surface most needs, and it is the only one lost.

**F2 — the summary has no closed window.** `apps/web/src/app/api/v1/admin/notification-dispatches/summary/route.ts:110`
runs `[{ $match: buildDispatchFilter(params) }, { $group: … }]` with optional
`from`/`to` and no `$limit`. An operator who supplies neither therefore groups
every row the 180-day retention window still holds, and the envelope echoes
`from: ""` / `to: ""` — a window that names no boundary at all.

**F3 — one corrupt row fails the page.** `apps/web/src/app/api/v1/admin/notification-dispatches/route.ts:164`
dereferences `(row.queuedAt as Date).toISOString()` while its siblings go through
`isoOrNull`/`hexOrNull`, and the cursor key extractor
(`buildCursorPage(rows, limit, (row) => ({ c: String((row.queuedAt as Date).getTime()), … }))`)
dereferences the same field. §19.5 requires every writer to set `queuedAt`; one
legacy or hand-edited row that violates it answers `500` for the whole page.

## Decision

**D1 — a resend whose transport send rejects answers `200` and writes a `failed`
ledger row.** The attempt is a ledger fact, so the row becomes the answer: on a
rejected `send()`, `mutate` catches the error and, **in the same transaction
(`{ session }`)**, inserts one new dispatch row built from the original's
`userId`/`tenantId`/`eventId`/`typeKey`/`channelGroup`/`channel` and `contactHash`,
the **current** template's rendered `subject`/`body` and its `templateVersion`,
`status: "failed"`, `skipReason: null`, `until: null`, `dedupeKey: null`,
`providerRef: null`, `attempts: 1`, `notificationId: null`,
`lastError: classifyRedeliveryError(error)` — the **shipped** classifier at
`apps/web/src/server/notifications/dispatch-redelivery.ts:58`, not a second one —
`queuedAt: now`, `failedAt: now`, `sentAt: null`, `deliveredAt: null`,
`expireAt: now + RETENTION_MS`, `originalDispatchId: <original _id>`. The handler
answers `200` with `{ dispatchId, originalDispatchId, typeKey, channel, status: "failed" }`.
`lastError` stays **off** the wire: the operator reads it from
`GET /admin/notification-dispatches`, where the row already serves it. The success
path is unchanged — one `sent` row, `200`, `status: "sent"`.

The failed row and the wrapper's `auditLogs` row commit or abort together; there
is **no write outside the transaction**, and the audit row keeps action
`admin.notification.resend`, target `{ kind: "notification_dispatch", id: <new id> }`
and `after: { typeKey, channel, status: "failed", originalDispatchId }` (redacted
by the wrapper, so the rendered copy and the digest stay absent). A **retryable**
failed row (`lastError.retryable: true`) is what the shipped
`notification-dispatch-retry` cron sweeps — it selects
`{ status: "failed", "lastError.retryable": true }` at
`apps/web/src/server/notifications/dispatch-retry.ts:152`; a non-retryable one
stays failed. This pack pins the row's `lastError`, **not** the sweep.

§9.1's reason gate, the OTP `422` and the 20/hour/admin cap are unchanged, and a
failed attempt consumes its token exactly as today — the limiter is charged
before the send.

**F4 residue — the provider call stays inside the mutation transaction.** The
transaction's wall time is bounded by the transport's own per-request timeout
(`MESSAGE_TRANSPORT_TIMEOUT_MS`, default `10_000 ms`, in
`apps/web/src/server/adapters/novu/novu-transport.ts`), far below the 60 s
`transactionLifetimeLimitSeconds`. Two residual risks are **recorded, not fixed**
in this lane: an operator configuring that timeout at or above the transaction
lifetime, and a `TransientTransactionError` retry re-running the callback after a
successful send. The fix — an `afterCommit` seam on `defineAdminMutation` that
moves the send outside the transaction — is a §9.1-wide change and is out of
scope here.

**D2 — the summary always aggregates a closed effective window and echoes it.**
`to` is the supplied non-blank `to`, else `systemClock.now()`; `from` is the
supplied non-blank `from`, else `to − 7 days`; both effective boundaries are
merged into the filter's `queuedAt` range (`$gte`/`$lte`). `buildDispatchFilter`'s
behaviour for the **list** route does not change. A boundary the client supplied
echoes **exactly as supplied**; a **computed** one echoes its ISO-8601 UTC
`toISOString()`. `from: ""` / `to: ""` can never be served again. There is **no
maximum-range `422`**: the 180-day TTL already bounds the data, and refusing a
long explicit audit window would defeat the endpoint's purpose. `groupBy`
defaulting and its `422` refusal, the empty-window answer and the bucket shape are
unchanged.

**D3 — `queuedAt` degrades to `null` instead of failing the page (read-side
only).** The list row's `queuedAt` becomes `string | null` mapped through
`isoOrNull(row.queuedAt)`, and the cursor key extractor degrades to `0` when
`row.queuedAt` is not a `Date`, so a page that ends on a corrupt row still answers
`200`. The accepted consequence is stated rather than hidden: such a page is
**terminal** for the `queuedAt`-keyed continuation, because the cursor it emits
carries `0` and cannot name the corrupt row's place in the descending order.
§19.5 is **unchanged** — the writer must always set `queuedAt`; `null` is a
read-side degradation of a row that violates that requirement, never permission
to write one. §9.5 gains the field bullet: `queuedAt` is an ISO-8601 instant and
`null` only when the stored value is missing or is not a date.

## Rejected alternatives

**Option (a) for F1 — a failed row plus the current error envelope.** Rejected
because the row would have to be written **outside** the aborted transaction (the
transaction the send just aborted), which also loses the wrapper's `auditLogs`
row: it breaks `defineAdminMutation`'s invariant that the mutation's writes and
its audit row neither survive alone. An attempt that leaves a ledger row but no
audit trail is exactly the pairing the wrapper exists to prevent, and a
second-connection write would make the endpoint's failure path the only one in
§9.1 that writes without a transaction.

**A default-less summary window with a maximum-range `422`.** Rejected because the
180-day TTL already bounds the data, and because refusing a long explicit audit
window defeats the endpoint's purpose: an operator investigating an incident
wants the widest window the ledger still holds, not a refusal. The defect is the
**silent** wide aggregation and the empty echo, not the window's length.

**A `$limit` on the summary's aggregation.** Rejected as a different defect: it
would truncate a bucket without saying so, which is a wrong answer rather than a
bounded one.

## Assumptions (resolved unilaterally, flagged for the GREEN)

- **The transport double delegates.** The resend spec mocks only
  `@/server/services/notification-transport` (the accessor the route reads) and
  delegates to the real memory transport unless a case arms a `TransportError`, so
  the twelve shipped arms keep their real send and only the rejected-send arms
  replace the answer.
- **`summary(query, cookie?)` gained an optional cookie.** The window arms sign in
  their own admin under a frozen `Date`; every existing call site is unchanged.
- **The cap arm signs in its own admin per case**, because the limiter is keyed
  per admin and a shared caller would spend its 20/hour window across the arms.
- **`queuedAt` degradation arms seed raw rows through the shared factory** with the
  field deleted, not a hand-spelled document, so the corrupt shape is a
  data-integrity fault and not a second writer convention.
- **The "echoes a supplied boundary verbatim" arm is green on arrival by design.**
  It is the guard that the GREEN must not normalise a supplied boundary while
  adding the defaults.

## Measurement

All counts are at the pin head `9945fc29` (the commit that carries both specs; the
only later change is this record and its ledger row).

- **Honest RED, both files:** `Test Files 2 failed (2) | Tests 9 failed | 37 passed (46)`,
  `Duration 18.11s`. Every failure is a status or echo assertion:
  - resend I6 (retryable) and I6 (non-retryable): `expected 500 to be 200` — the
    thrown `TransportError` aborts `withTransaction`;
  - resend I5 (cap): `resend 1 of the allowed 20: expected 500 to be 200`;
  - summary I8 default / from-only / to-only / blank:
    `expected '' to be '2027-01-08T12:00:00.000Z'` (and the same shape for
    `2027-01-15T12:00:00.000Z`, `2026-12-31T12:00:00.000Z`, twice the default);
  - list I9 both arms: `expected 500 to be 200` — the two `queuedAt`
    dereferences.
- The 36 shipped arms (12 resend + 24 dispatches) stay green, and so does the
  supplied-boundary echo guard, which is the eleventh new case and green on
  arrival by design.
- `tsc -p apps/web/tsconfig.json --noEmit` exit 0; the whole unit project is green
  (`247 files, 4496 passed, 3 skipped`), so the `docs/openapi.json` drift gate
  stays green in RED — this pack changes no schema the committed document holds.
- `eslint` exit 0 and `prettier --check` clean on every touched file.

## Consequences

- A rejected resend is now a ledger fact an operator can read: one `failed` row
  with its classification, one audit row, one `200`. The original row is never
  edited, and nothing is written outside the transaction.
- A retryable failed row is picked up by the shipped retry cron with no change to
  that cron; a non-retryable one is a permanent record of a refused attempt.
- The summary can no longer group the whole retention window by accident, and its
  envelope always names two real instants. The list route's own filter is
  untouched, so its existing behaviour and pins stay valid.
- A corrupt `queuedAt` costs one `null` cell and one un-followable cursor instead
  of a `500` for every row on the page. The writer requirement in §19.5 is
  unchanged, so this cannot become a licence to omit the field.
- The GREEN owes three route modules plus a regenerated `docs/openapi.json` (the
  list row's `queuedAt` becoming nullable is the expected delta; the resend schema
  is unchanged), and must not edit a spec, this record or the ledger row.

## Out of scope (recorded, not pinned)

- The retry sweep's own behaviour over the new `failed` rows: this pack pins the
  row's `lastError`, not the sweep's selection or backoff.
- The `afterCommit` seam for F4's two residual risks; it is a §9.1-wide change.
- Any write-side change to `queuedAt`: §19.5 is unchanged and the pin is
  read-side only.

## Numbering note

The decision card allocated `1015` after a sweep whose trunk snapshot held `1014`
as the highest landed record. OP-148 landed `ADR-1015`/`ADR-1016` (PR #1082)
between that sweep and this card's run, and the OP-147 deferred-release pin then
consumed `1024`, so `1015` was unusable and `1024` was in flight. At this base
`1024` has landed as [ADR-1024](ADR-1024-op147-deferred-release-clears-until-red.md),
no ref carries an `ADR-1025` file, no open PR adds one, and no live card body
carries `Consumes: 1025` — measured, and the record is minted here. The four
pool-mirror cells advance `1025` → `1026`.
