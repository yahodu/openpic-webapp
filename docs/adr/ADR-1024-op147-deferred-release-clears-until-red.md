# ADR-1024 — A released quiet-hours deferral clears `until` (RED)

- Status: Accepted (RED pin)
- Date: 2026-12-07
- Card: `t_7e88d711` (TEST, RED by design) → `t_bcfaa9c1` (GREEN), lane `7-Admin`,
  epic `Admin Notifications`
- Branch: `OP-147-task-deferred-release-clears-until` (worktree
  `/root/openpic/openpic-webapp/.worktrees/t_7e88d711`)
- Number: **pool draw `1024`** from the `unallocated (future lanes)` pool
  (ADR-0300 §11 item 18; the `0300`–`0319` block is exhausted and `1023` is
  ADR-1023's). At this base the four pool-mirror cells read `1024`; they advance
  to `1025`, no cell is lowered.
- References: contract §9.5 (the `status` enum and the `until` sentence added by
  ADR-1012 **D2**), schema §19.5, ADR-1012, ADR-0120, ADR-0130
- Amends: none. Changes no production file. The GREEN is the card that edits
  `apps/web/src/server/notifications/dispatch-redelivery.ts`.

## Context

PR #1081 (squash `0a6de4f6`) added a sentence to contract §9.5 and repeated it as
ADR-1012 **D2**: `until` is an ISO-8601 instant or `null`, **non-null only on a
`deferred` row**. Nothing enforces it after the quiet-hours release sweep.

The sweep reads `{ status: "deferred", until: { $lte: now } }`, hands each row to
`redeliverDispatchRow`, and that module writes the row's next state through
**two** separate `$set` calls: `recordFailure` writes `status: "failed"`, and the
success arm writes `status: "sent"`. Neither touches `until`, and no other module
clears it after creation — `fan-out.ts`, `digest.ts`, the template test-send and
the resend route write `until: null` only when they _create_ a row. A released
row therefore keeps the window end it was deferred until, while its status is no
longer `deferred`.

The reviewer's probe at the merged head measured the defect rather than
inferring it:

```
before {"status":"deferred","until":"2026-12-08T07:00:00.000Z"}
after  {"status":"sent",    "until":"2026-12-08T07:00:00.000Z"}
```

F1-a and F1-c were pinned by that probe's copy; the terminal `failed` arm was
unmeasured. No shipped case covers the released row's shape:
`notification-quiet-hours-release.test.ts` asserts `until` only on the deferred
row, and ADR-1012's fixtures seed `sent` rows with `until: null` by hand.

## Decision

**D1 — the success arm clears `until`.** Releasing a deferral at an instant after
`WINDOW_END` stores `status: "sent"` **and** `until: null`. The stored document is
asserted explicitly (`expect(row.until).toBeNull()`), not by an absence check:
§19.5 declares the field `date | null`, so a row that omits it has a different
shape from the one every creating write stores.

**D2 — the terminal `failed` arm clears `until` too.** A release whose transport
rejects stores `status: "failed"` and `until: null`. This is a second `$set` in a
second function, so it is pinned separately: a fix that clears the success arm
alone leaves the `failed` rows contradicting the same sentence, and the pair is
what catches that near-miss (measured below).

**D3 — the invariant is pinned on the wire, not only in the document.** `GET
/api/v1/admin/notification-dispatches?userId=…&status=sent` serves the released
row with `until: null`. §9.5 is a statement about the served row, and the route
turns an absent field and a stored `null` into the same serialised `null`, so the
wire case is the one that keeps the published shape stable whatever the GREEN
writes.

**D4 — the field is cleared to `null`, not removed.** The card suggested
`$unset: { until: "" }` as the near-fix. Measured, that leaves the field
**absent** from the document: F1-a and F1-b red with `expected undefined to be
null`, while F1-c stays green (the route maps `undefined` to `null`). The pin
follows the contract text and the creating writes instead — `until: null` inside
the existing `$set` — which measured 8/8 green. This is the only place this
record deviates from the card body, and the card's own assertion requirement
(`toBeNull`, "not an absence check") is what it follows.

## Assumptions (resolved unilaterally, flagged for the GREEN)

- **A retryable rejection is a terminal `failed` row here.** The failing-transport
  fixture throws `TransportError({ retryable: true, code: "http", status: 503 })`.
  `recordFailure` writes `status: "failed"` with that classification on every
  classified transport failure, whatever `retryable` says; the outer retry sweep
  is what later re-selects retryable rows. The pin therefore asserts the write the
  release itself performs, not a retry policy.
- **The deferral's own instants are reused, never literals.** `INSIDE` and
  `WINDOW_END` are anchored to the real clock (`ANCHOR_DAY`) because every row
  carries a 180-day `expireAt` and the TTL monitor evaluates it against the real
  clock (ADR-0146). A literal past instant can be TTL-deleted mid-run.
- **The wire case filters by `userId` and `status=sent`.** That is the narrowest
  read that reaches the released row; the unfiltered read is pinned by
  `admin-notification-dispatches.test.ts` §I7 and is not duplicated here.

## Measurement

All counts are at the pin head `0ab37e60`.

- **Honest RED:** `3 failed | 5 passed (8)` — F1-a `expected
2026-12-08T07:00:00.000Z to be null`, F1-b the same, F1-c `expected
'2026-12-08T07:00:00.000Z' to be null`. The five shipped cases stay green.
- **Satisfiability, both arms:** `until: null` added to both `$set` calls in a
  throwaway worktree reads `8 passed (8)`.
- **The pair is load-bearing:** the success arm alone reads `1 failed | 7 passed
(8)` — only F1-b reds — so a one-arm fix is caught by exactly one pin.
- **The `$unset` shape is discriminated:** `$unset` on both writes reads `2 failed
| 6 passed (8)`, with F1-a/F1-b at `expected undefined to be null` and F1-c
  green. The document reads pin the field's presence; the wire case pins its
  served value.
- `tsc -p apps/web/tsconfig.json --noEmit` exit 0, `eslint` 0 problems,
  `prettier --check` clean. The probe worktree was removed and `git status
--short` in the pin worktree holds the spec file and this record only.

## Consequences

- A `sent` or `failed` row can no longer carry a deferral window end, so the
  admin ledger's `until` answers the question §9.5 says it answers.
- The GREEN must edit one module, two writes, and must not edit the spec. The
  pins are RED on `origin/main` by design, so the PR is a draft and is never
  merged on its own.
- The release sweep's read (`status: "deferred"`, partial index
  `dispatches_status_until_deferred`) is unaffected: `until` is cleared only after
  a row leaves `deferred`.

## Out of scope (recorded for the GREEN)

- Deciding whether `until` should instead be **retained** (which would amend
  §9.5's sentence and ADR-1012 D2) is not this card's; the alternative is named on
  the GREEN card.
- The summary endpoint, the status enum and the `until` projection are untouched.
- The retry sweep's own `failed` rows (a non-deferred row that fails a retry) are
  not pinned: they never carried a non-null `until`, so the invariant cannot be
  violated there on this head.
