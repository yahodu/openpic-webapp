# ADR-1012 — `status: "deferred"` joins the §9.5 closed enum, with the row's `until` and the summary's `counts.deferred`

- Status: Accepted (contract decision; RED pin)
- Date: 2026-12-04
- Card: `t_359daf5b` (RED; the decision is card `t_47e59cf0` **option A**),
  GREEN `t_b9d24fea`, lane `7-Admin`, epic `Admin Notifications`
- Branch: `OP-147-task-deferred-status-enum` (draft PR; stacked on the OP-147
  lane branch, since the admin surface it edits exists only after that lane)
- Worktree: `/root/openpic/openpic-webapp/.worktrees/OP-147-deferred-status-enum`
- Number: **`Consumes: 1012`** — reserved for this card by the allocator
  (`t_47e59cf0`), so this is not a fresh draw. The numbers in flight at this cut
  are `1013` and `1014` (both landed on the OP-147 lane head, which is this
  branch's base), the four pool-mirror cells in `docs/adr/README.md` read
  `1015`, and `1011` is ADR-1011's. No cell moves and none is lowered.

## Context

Three surfaces disagree, and each is measured rather than inferred.

**The ledger writes a seventh status.** `apps/web/src/server/notifications/fan-out.ts`
writes `{ status: "deferred", skipReason: null, until: new Date(decision.until) }`
on the quiet-hours deferral path (ADR-0120 §Quiet-hours deferral + release).
`apps/web/src/server/notifications/quiet-hours-release.ts` then reads
`{ status: "deferred", until: { $lte: now } }` to release it, and
`apps/web/src/server/db/indexes.ts` declares `dispatches_status_until_deferred`
partial on `status: "deferred"` (ADR-0124) — so the value is not a stray write:
it is a stored, indexed, swept state.

**The admin surface says there are six.** In `docs/API Contract.md` §9.5 the
status bullet read
`status ∈ queued | sent | delivered | failed | skipped | bounced`, §9.5 carried
**no `until` field at all**, and the summary sentence named sent/delivered/bounce/skip
rates over a `counts` set of the same six keys. In
`docs/Notification and Database Design.md` §19.5 the `status` row carried the same
six values and the table had **no `until` row** — the row after `status` is
`skipReason`. In code, `DISPATCH_STATUSES` in
`apps/web/src/server/admin/dispatch-forensics.ts` was the same six-value closed
set, and `buildDispatchFilter` refused anything outside it with
`422 validation_failed`.

**The contradiction is reachable from the documented endpoints.** The same §9.5
list returns rows whose `status` is `deferred`, while its own filter refuses
`status=deferred` with `422`. Support therefore sees a row it cannot ask for by
status. The unit arm named "accepts every status the ledger stores" in
`apps/web/src/test/unit/admin-dispatch-filter.test.ts` was factually false: the
ledger stores seven.

**Neither the deferral records nor ADR-1011 decided this.** ADR-0120 fixes the
ledger row's shape, the deferral and the release sweep; ADR-0124 fixes the
partial index's filter scope; neither mentions the admin read surface. ADR-1011
§Assumptions item 11 recorded the gap explicitly — "The `deferred` status is
likewise absent from §19.5's six-value status list while the fan-out writes it" —
and left it to whoever owns §19.5. That is this card.

## Decision

**D1 — `deferred` is the seventh value of the §9.5 `status` enum.** The closed
set becomes
`queued | sent | delivered | failed | skipped | bounced | deferred`, in the
contract bullet, in §19.5's `status` row, in `DISPATCH_STATUSES`, and in the unit
case's `STATUS_VALUES`. The "**normalised by the adapter**, never a vendor
string" clause stays scoped to the six provider values: `deferred` never reaches
the adapter, because no send was attempted. The first six remain the only values
a provider receipt can produce.

**D2 — the list row publishes `until`.** `GET /admin/notification-dispatches`
serves `until` as an ISO-8601 instant or `null`, non-null **only** on a
`deferred` row, and its meaning is the instant the release sweep may re-send the
row. A deferred row without `until` cannot be answered — the reader could see
that a send was postponed but not until when — and a row that omitted the field
would make the reader guess whether `null` means "not deferred" or "field
missing". §19.5 gains the matching `date | null` row it lacked.

**D3 — the summary counts `deferred` and keeps it in the denominator.**
`counts` carries one key per status — seven — and `rates` stays
`{sent, delivered, bounce, skip}`. A `deferred` row is an **attempt not yet
made**, so it is in the denominator exactly like `queued` and `failed` and is
never a numerator: a rate that dropped it would overstate delivery in precisely
the window where the platform deliberately postponed sending. `rates.sent` for
one sent row and one deferred row is `0.5`, not `1`.

**D4 — the `skipReason` vocabulary is unchanged.** `quiet_hours_deferred` stays
in the enum, and the contract bullet now says what is true: a deferred row stores
`skipReason: null`, so `status=deferred` is the query that reaches those rows.

**D5 — this record changes no production file.** It adds the pins, the two
contract sections and this record. `DispatchStatus`, `DispatchCounts`, the list
projection and the summary `$group` are the GREEN's (`t_b9d24fea`).

## Rejected: option B — keep six statuses and document `skipReason=quiet_hours_deferred` as the way to find deferred rows

Option B was not rejected on taste; it is **inert, measured**. The deferral
branch writes `skipReason: null` (`fan-out.ts`, the same `dispatchBase` call that
writes `status: "deferred"`), and
`apps/web/src/server/notifications/resolve-channel.ts` states in its own type
comment that `quiet_hours_deferred` "is never returned as a `skip` — the §5 flow
_schedules_ the send after the window, so it surfaces on the `defer` decision
instead". So **no row carries `skipReason: "quiet_hours_deferred"`**: the value
exists only in the decision vocabulary, and a filter on it answers an empty list
for every deferred row in the ledger. Under B the list would still return a
status its own filter refuses _and_ would offer no working filter that reaches
those rows — the two defects compounded rather than one removed.

## Compatibility

**Adding an enum member is non-breaking; removing one is breaking.** A consumer
that filters on the six values, or that switches over them with a default arm,
keeps working when a seventh appears; a consumer that stored
`skipReason=quiet_hours_deferred` as a query keeps working because the value
stays (D4). That asymmetry is why the `skipReason` member is retained rather than
tidy-removed: a documented value is a stored query vocabulary, and dropping it
would break callers this record cannot enumerate.

`rates` is unchanged in name and arity, so a dashboard reading
`{sent, delivered, bounce, skip}` is untouched. `counts` gains a key, which a
consumer must tolerate: one that iterates keys sees seven, one that reads the six
it knows still reads them. The list row gains a field, which a strict
`additionalProperties: false` client schema would reject — and that is the
intended direction of the change: the field is now part of the response.

## ADR-0120, ADR-0124 and ADR-1011 are unamended

- **ADR-0120** fixes the ledger row (`status: "deferred"`, `until`, no
  `skipReason`), the deferral and the release sweep. All three are unchanged;
  this record only makes the admin read agree with them.
- **ADR-0124** fixes the partial index's filter scope. The index is untouched.
- **ADR-1011** D1 and D5 delegate the closed status and skipReason sets to "the
  closed enums of §9.5", so widening §9.5 keeps both decisions true without
  editing the record; its §Assumptions item 11 is answered here rather than
  amended there. §19.5's `status` row and the missing `until` row are the two
  document edits, and neither contradicts ADR-1011's text.

## Measured RED (this branch, before the GREEN)

- `apps/web/src/test/unit/admin-dispatch-filter.test.ts`: the arm
  "accepts and emits every status the ledger stores, deferred included" throws
  `AppError: The request body is invalid.` from `refuse` via
  `buildDispatchFilter` — i.e. the closed six-value set refuses `deferred` before
  any assertion about emission can run. The refusal arm stays green
  (`delivered-ish` → `422 validation_failed`, `details.fields: ["status"]`).
- `apps/web/src/test/unit/admin-dispatch-summary-rates.test.ts`: the denominator
  arm answers `expected { sent: 1, delivered: +0, …(2) } to deeply equal
{ sent: 0.6, delivered: +0, …(2) }`, because the six-term sum drops the four
  deferred rows. The "never a send" arm is green by construction today (it
  becomes load-bearing only if a GREEN maps `deferred` onto `sent`), and the
  file's `counts()` factory does not compile: three `TS2353` diagnostics say
  `'deferred' does not exist in type 'DispatchCounts'` and
  `… in type 'Partial<DispatchCounts>'`. That is the wire-shape half of the pin —
  no cast, no `as never`, no `@ts-expect-error`; the GREEN adds the member.
- `apps/web/src/test/integration/admin-notification-dispatches.test.ts`: six
  cases red, eighteen green. The exact reasons:
  `expected { …(19) } to match object { …(10) }` with `- "until": null` missing
  from the served row; `expected 422 to be 200` for
  `?status=deferred` (the filter refuses the status the list returns);
  `expected undefined to be 1` for `counts.deferred`; and three exact
  `counts`/`bucket` comparisons that lack the `deferred` key.
- `apps/web/src/test/factories/dispatch-row.ts` needed **no change**: at this
  head it already carries `until?: Date | null` and defaults it to `null`, so the
  factory's `dispatchBase` shape (`status: "queued"`) is intact and this card
  adds no factory edit.

## Assumptions and open questions

1. **The §9.5 example now holds two rows.** The card asked for `"until":
"2026-…Z"` in the example row, but that row's status is `skipped`, and the
   field's own sentence says a non-null `until` exists **only** on a `deferred`
   row. The two halves are satisfied together: the skipped row shows
   `"until": null`, and a second example row carries `status: "deferred"` with
   `skipReason: null` and the instant. A non-null `until` on the skipped row
   would have documented the one pairing the ledger never writes.
2. **The summary paragraph names the seven `counts` keys in prose, not a JSON
   example.** §9.5's summary section is prose plus a pointer to the index; adding
   a second example envelope would duplicate a shape `ADR-1011` §D5 already
   pins, so one sentence states the seven keys and the denominator rule.
3. **The two integration summary cases that compare `counts` exactly gained
   `deferred: 0`.** That is required for the pins to be satisfiable once the
   seventh key is served — an exact `toEqual` on a six-key object can never pass
   against a seven-key response — and it weakens nothing: the new arm asserts
   `counts.deferred: 1` where a deferred row is present.
4. **`until` is published on every row, not only on deferred rows.** A field
   present only conditionally would leave the reader distinguishing "null" from
   "absent"; the same reasoning `ADR-1011` used for `providerRef: null`.
5. **No new error code.** The refusal path is unchanged
   (`validation_failed` with `details.fields: ["status"]`), so `?status=nonsense`
   still answers the §0.6 envelope.
6. **The draft PR's base is the OP-147 lane branch, not `main`.** The admin
   surface these pins edit (including §9.5's list section) exists only after that
   lane lands, so the pack is stacked; it must not merge on its own.

## Out of scope

- The production change (the GREEN `t_b9d24fea`: the enum member, the `until`
  projection, the `$group` accumulator).
- Resending a released deferred row, and the redelivery path — the release sweep
  and OP-96's retry sweep own those.
- The admin UI.
- A readiness/latency statement about the `dispatches_status_until_deferred`
  index, which ADR-0124 already scopes.

## Correction recorded after the merge (docs-only)

Two statements in the header and in §Assumptions item 6 are a snapshot of the cut, not of the landed
state, and are corrected here without editing those historical sentences:

- `Consumes: 1012` is unchanged and stays unique in the merged ledger. The allocation prose is stale:
  at the merged head the four pool-mirror `Next free` cells read `1024`, and `1013`/`1014` are on the
  trunk (the OP-145 lane), not on this branch's base. Nothing was lowered at any point.
- The PR's base was **`main`**, not the OP-147 lane branch: the lane squash-merged before this head was
  rebased, so the record merged on its own. §Assumptions item 6 describes the pre-rebase intent.
