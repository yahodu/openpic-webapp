# ADR-1026 — A rejected admin resend is logged as `notification.dispatch_failed` (RED)

- Status: Accepted (RED pin)
- Date: 2026-12-07
- Card: `t_c40816de` (TEST, RED by design) → `t_3ba3fb3b` (GREEN), routed finding
  **F-5** of the landing review `t_24dab0f8` (PR #1100), lane `7-Admin`, epic
  `Admin Notifications`
- Branch: `OP-147-task-resend-dispatch-failed-log-red` (worktree
  `/root/openpic/openpic-webapp/.worktrees/t_c40816de`)
- Number: **Consumes: `1026`** — a **pool draw**, because the OP-147 lane holds no
  reserved block and the `0300`–`0319` block is exhausted (ADR-0300 §11 item 18).
  At this base the four pool-mirror cells read `1026` (ADR-1025's draw had advanced
  them from `1025`); they advance to `1027`, and no cell is lowered.
- References: contract §9.5 (the `contactHashPrefix` sentence),
  `docs/CONVENTIONS.md` §5.1 (level policy) and §5.3 (redaction), ADR-0002 (the
  logging port), ADR-1011 §D8, ADR-1025 (§D1, the failed-attempt ledger row),
  `apps/web/src/server/http/respond.ts` (`event: "http.error"`),
  `apps/web/src/server/notifications/fan-out.ts` (the shipped
  `notification.dispatch_failed` convention)
- Amends: none. Changes no production file. The GREEN is the card that edits
  `apps/web/src/app/api/v1/admin/notifications:resend/route.ts`.
- **Consumers:** `apps/web/src/test/integration/admin-notification-resend.test.ts`

## Context

ADR-1025 §D1 made a rejected transport send a ledger fact: the resend route
catches the rejection, writes one `status: "failed"` row inside the mutation's
transaction, and answers `200` with the ledger facts. Before that change the
rejection escaped the mutation, `errorResponse` answered `500`, and
`apps/web/src/server/http/respond.ts` logged the failure at `error`
(`event: "http.error"`, `status: 500`, `err`). The `200` therefore removed the
only error-level line this endpoint ever emitted: a provider outage on
`POST /api/v1/admin/notifications:resend` is now invisible to error-level
alerting, and only the ledger row records it. The landing review routed that gap
as finding F-5.

Two conventions already answer it. The shipped fan-out writes the identical
ledger fact to the log —
`getLogger().error("notification.dispatch_failed", { event, typeKey, channel, code, contactHashPrefix })`
in `apps/web/src/server/notifications/fan-out.ts` — and `docs/CONVENTIONS.md`
§5.1 puts an upstream contract break at `error`. Nothing measured the resend
route against either, and the DoD requires a structured log line for new
behaviour.

## Decision

**D1 — the rejected send emits exactly one `error` line named
`notification.dispatch_failed`.** The `event` field (and, as the fan-out does,
the message) carries that name, and one attempt produces one line: a second line
for the same attempt pages twice. The sink used by the pin is installed on the
**process** logger (`setLogger`), which is what both `getLogger()` and a
`requestLogger(...)` child derive from, so the pin does not decide which of the
two the route calls.

**D2 — the line carries ledger facts only: `typeKey`, `channel`, `code`,
`contactHashPrefix`.** `code` is `classifyRedeliveryError(error).code` — the same
classifier that fills the row's `lastError`, so the alert and the row cannot
disagree. `contactHashPrefix` is **six** characters of the original row's
`contactHash`, the rule contract §9.5 publishes and the shipped
`contactHashPrefix()` helper (`apps/web/src/server/admin/dispatch-forensics.ts`)
applies. The `retryable` flag is permitted beside them (the GREEN card names it)
but is not pinned: it is the row's classification, not an alerting dimension.

**D3 — the line is a correlation handle, never a copy of the message.** No
recipient address, no rendered subject or body, no full digest, no provider error
text (§0.15, ADR-1011 §D8). Six hex characters correlate "did we ever reach this
address?" without making the log a harvestable contact list, which is exactly the
sentence §9.5 publishes for the wire field. The pin asserts the absence of all
five in the serialised line, not the presence of a redaction marker.

**D4 — the control half runs in the same case.** With the same sink still armed
and the transport healthy, a resend that succeeds must emit **no**
`notification.dispatch_failed` line. The failing half already proves the sink is
connected, so the control cannot pass vacuously; running both halves in one case
is what keeps them armed against the same logger instance.

**D5 — the sink runs at `trace`, and is restored in `afterEach`.** At `trace` a
line emitted at the wrong level reds as `expected 'warn' to be 'error'` (measured
below) instead of leaving the sink silently empty, so "no line" and "wrong level"
are different failures. `previousLogger` is captured before `setLogger` and put
back in the file's existing `afterEach`, beside the fake-timer and transport-double
restores, so no later arm in the file writes into a sink this case owns.

## Assumptions (resolved unilaterally, flagged for the GREEN)

- **Six characters, not the fan-out's eight.** `fan-out.ts` logs
  `hash?.slice(0, 8)` while contract §9.5 and `dispatch-forensics.ts` publish
  six for the field of the same name. The card body, §9.5 and the GREEN card's
  own instruction ("`contactHashPrefix` comes from the shipped
  `contactHashPrefix()` helper … six characters, the same rule §9.5 publishes")
  all agree on six, so the pin follows six. The fan-out's eight-character log
  field is a **residual divergence**, recorded here rather than fixed: the
  fan-out is not this card's file, and a pin on it would need its own card.
- **The line's position in the route is the GREEN's choice, with one
  constraint.** It must be emitted after the row is written and must not be able
  to escape the `catch`/mutation, or a throwing logger would turn the `200` into
  a `500`. The pin says nothing about placement; the near-fix below puts it after
  `insertOne` and before the return.
- **`original.contactHash` is typed loosely.** `original.contactHash ?? null`
  does not typecheck (the stored field is `{} | null`); the shape that compiles
  is `typeof original.contactHash === "string" ? original.contactHash : null`.
  The pin reads the value the route _wrote_, so the cast is the GREEN's problem,
  not the spec's.
- **The case is named `F5:`.** The shipped arms in this spec are labelled
  `I3`–`I6`; this one carries the review's finding id so the RED line is
  greppable from the routing card. No shipped case is renamed.

## Measurement

All counts are at the pin head `2a8b6d77` (`2a8b6d77` is the test-only commit).

- **Honest RED:** `Test Files 1 failed (1) | Tests 1 failed | 15 passed (16)`,
  the single failure being
  `F5: logs one notification.dispatch_failed line for a rejected send and none for a delivered one`
  at `AssertionError: expected [] to deeply equal [ 'notification.dispatch_failed' ]`.
  The fifteen shipped arms are untouched and green.
- **Satisfiability:** adding the fan-out-shaped line to the route's `catch`
  region (after `insertOne`, `if (lastError !== null)`, `getLogger().error(…)`
  with the shipped `contactHashPrefix()` helper) reads `Tests 16 passed (16)`
  and `tsc --noEmit` exit 0. The route file was restored byte-identically
  (`sha256 02875fc6936bc7f1…` before and after).
- **The prefix length is load-bearing:** the same line with `slice(0, 8)` reds
  exactly one case (`1 failed | 15 passed`).
- **The level is load-bearing:** `getLogger().warn(…)` reds exactly one case at
  `AssertionError: expected 'warn' to be 'error'`.
- **The privacy clause is load-bearing:** the same line plus
  `subject: rendered.subject` reds exactly one case at
  `AssertionError: expected '{"event":"notification.dispatch_faile…' not to contain 'Welcome to OpenPic'`.
- `tsc -p apps/web/tsconfig.json --noEmit` exit 0, `eslint` 0 problems,
  `prettier --check` clean on the spec. The probe restored the tree: `git status
--short` holds the spec file and this record only.

## Consequences

- A provider outage on the resend endpoint is an `error` line again, on the same
  event name the fan-out already uses, so one alert rule covers both paths.
- The line names no contact and no rendered copy, so it can be shipped to the
  log vendor without widening the harvestable surface (§5.3 redaction stays the
  backstop, never the justification).
- The GREEN must edit one production module and must not edit the spec. The pin
  is RED on `origin/main` by design, so the PR is a draft and is never merged on
  its own; the GREEN carries the spec unchanged and closes the draft as
  superseded.
- The route answers `200` with no line at all on a **non-`TransportError`**
  rejection path only if the GREEN logs nothing there; the pin arms a
  `TransportError`, so the classifier's other branches stay covered by the
  behaviour cards (`t_46976f7f`), not by this log pin.

## Out of scope (recorded for the GREEN)

- **The summary endpoint, the list endpoint and contract text are untouched.**
  §9.5 already publishes the six-character rule; no contract or OpenAPI delta is
  owed.
- **No alerting rule, dashboard or vendor query is added.** The event name is the
  shipped one, so an existing rule keeps working.
- **The fan-out's eight-character log field is not reconciled** (see
  Assumptions) and no `notification.dispatch_failed` payload is added to
  `processLogCapture` assertions elsewhere.
- **A throwing logger is not pinned.** The GREEN card states the constraint in
  prose ("a throwing logger must not turn the `200` into a `500`"); pinning it
  needs a logger double that throws from `error()`, which this card does not
  scope.
