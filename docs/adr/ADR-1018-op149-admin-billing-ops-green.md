# ADR-1018 — OP-149 admin billing operations, credits, webhook replay and reconciliation (GREEN)

- Status: Accepted (GREEN implementation)
- Date: 2026-12-06
- Card: `t_34562e14` (GREEN of RED `t_284eba91` / [ADR-1017](ADR-1017-op149-admin-billing-ops-red.md)),
  lane `7-Admin`, epic `Admin Billing Ops`
- Branch: `OP-149-task-admin-billing-ops-red` (one squash carries the pins, ADR-1017,
  this record and the implementation; worktree
  `/root/openpic/openpic-webapp/.worktrees/t_284eba91`)
- Number: **pool draw `1018`** from the `unallocated (future lanes)` pool
  (ADR-0300 §11 item 18; the `0300`–`0319` block is exhausted and the four
  `Next free` cells that mirror the pool read `1018` on this branch — `1017` is
  ADR-1017's). They advance `1018` → `1019`.
- **Consumers:** the eight modules ADR-1017 named —
  `apps/web/src/server/admin/subscription-patch.ts`,
  `apps/web/src/server/admin/billing-reconciliation.ts`,
  `apps/web/src/app/api/v1/admin/subscriptions/route.ts`,
  `apps/web/src/app/api/v1/admin/subscriptions/[subscriptionId]/route.ts`,
  `apps/web/src/app/api/v1/admin/subscriptions/[subscriptionId]/credit/route.ts`,
  `apps/web/src/app/api/v1/admin/webhook-events/route.ts`,
  `apps/web/src/app/api/v1/admin/webhook-events/[eventId]/replay/route.ts`,
  `apps/web/src/app/api/v1/admin/billing/reconciliation/route.ts` — plus
  `apps/web/src/server/admin/subscription-dto.ts` (the served-row projection),
  `apps/web/src/server/billing/jobs/billing-reconcile.ts` (`subscriptionRefOf`
  exported), `apps/web/src/server/http/route-registry.ts`,
  `apps/web/src/server/audit/audit-log.ts`,
  `apps/web/src/server/admin/define-admin-mutation.ts` and `docs/openapi.json`.

## Context

ADR-1017 pinned the executable contract of contract §9.7 and named the four
sentences that cost money when implemented carelessly: the C6 patch validator
must refuse rather than ignore, the manual create must be
entitlement-effective, the replay must delegate to the shipped projection, and
the reconciliation must page once per divergent subscription. Its D1–D8 are the
behaviour; this record says where the behaviour lives and what the GREEN had to
decide that the pins do not state.

The 80 pins are untouched: no test, mock, fixture or factory is in this diff.

## Decision

**D1 — the validator is one pure function, and the route only coerces.**
`subscriptionPatchUpdate(body)` is the whole C6 decision (`forbidden_field`
outranks `validation_failed`; fields sorted ascending; an empty body is a
refusal). The route's only job before calling it is to turn the two wire
instants into `Date`s, and a string that will not parse stays a string so the
validator refuses it as a wrong shape instead of the write storing an
`Invalid Date`.

**D2 — the served row is one projection, shared by every subscription write.**
`subscription-dto.ts`'s `projectSubscriptionRow` renders the §14.3 row with
`_id` as `id` and `externalRefs` dropped; the list, the create and the PATCH all
answer through it, so the projection cannot drift between the three surfaces
that serve the same document.

**D3 — the manual create snapshots the plan, and the index still decides.**
`activePlanKey` = `subscribedPlanKey` = the plan's `key`,
`subscribedPlanVersion` = the plan's `version`, `currency` and `billingCycle`
from the plan's active price, `externalRefs: []`, `statusHistory` entry
`{from: null, to: "active", actor: "admin"}`. The partial unique index is the
authority and the route's own live-row read exists only to name the holder in
the `409`. A retired or unknown `planKey` and an unknown `tenantId` are refused
before any insert.

**D4 — the PATCH writes the six fields and, on a move only, one history
entry.** One `$set` plus `updatedAt`; `$push` of
`{from, to, at, reason, actor: "admin"}` only when `status` actually moved, so a
repeated identical PATCH appends nothing. The audit row's `before`/`after` are
narrowed to the changed keys. Nothing outside `subscriptions` and `audit_logs`
is written (the I6 diff).

**D5 — the credit is one ledger row with the row's own currency.** `kind`
defaults to `credit` (`adjustment` when asked), `status: "succeeded"`,
`currency` copied from the subscription — never from the body — and
`idempotencyKey: credit:<new row id>`, so two operator clicks are two distinct
entries and neither can collide with a provider-derived key. The subscription is
not touched.

**D6 — the replay re-reads outside the mutation's session.** The route calls
`projectProviderWebhookEvent(eventId, { db })`, which commits on its own
connection, and then re-reads the inbox row **without** the caller's session:
a session-scoped read would still see the pre-replay document and answer the old
`processResult`. The idempotency itself is the shipped projection's
(`idempotencyKey` + provider-event watermark), not this route's.

**D7 — reconciliation reuses the cron's ref parser.** `subscriptionRefOf` became
an export of `billing-reconcile.ts` rather than a copy, so the admin view and
the cron can never disagree about which rows the provider owns. The window is
the stored `updatedAt`, inclusive; a ref-less row is `skipped`, a failed
`fetchStatus` is `unavailable[reason: "provider_error"]` and emits nothing, and
`admin.billing.manual_review` is emitted once per status-divergent row with the
row's own `tenantId` and `subjectRef {kind: "subscription", id}`.

**D8 — the surface is declared.** The six routes are registered in
`ROUTE_REGISTRY` (`admin` label, `admin` rate class, `§9.7`; the four mutations
`idempotency: "required"`), `docs/openapi.json` is regenerated so the drift gate
stays green, and the target-kind union `webhook_event` is appended to both
`AuditTargetKind` and `AdminMutationTarget`.

## Evidence

Measured at the implementation head `b53b31ac`: focused unit `50 passed (50)`
for the two pure-module pins, focused integration `30 passed (30)` for the four
route suites, full unit `240` files / `4315 passed | 3 skipped`, `tsc` exit 0,
`eslint` 0 errors, `prettier --check` clean, and the OpenAPI drift case plus the
`adr-*` guard family green.

## Consequences

- A content, media, biometric or identity key in a subscription PATCH is now a
  named `422 forbidden_field` instead of a silent no-op, so C6 is enforced where
  a human could break it.
- An Enterprise deal grants the plan it bought through the shipped entitlement
  read model on the same request, with no provider mandate to backfill later.
- A replay can be clicked all day without adding a second `charge` row, and a
  provider outage during reconciliation never pages the operator once per
  subscription.
- The dunning cohort is one indexed read, so an incident review does not need
  the provider dashboard for the rows we own.

## Residuals (handed to the next RED cycle, not implemented)

- The list reads' `?cursor=` continuation beyond the first envelope is unpinned;
  it is implemented with the shipped `parsePageQuery`/`buildCursorPage`.
- `Location` on the two `201`s is served but unpinned, and `Idempotency-Key`
  replay semantics for these POSTs are unpinned (§0.9 makes them optional).
- `unavailable[].reason` answers only `provider_error`: the contract enumerates
  no other reason.
- Reconciliation compares the §14.3 status pair only — plan, amount and period
  divergences are out of scope because `fetchStatus` answers only the pair.

## Alternatives

- **A Zod strict object as the patch validator** — rejected by the pins: a
  strict object reports its own shape error, while the contract names the
  refusal (`forbidden_field`) and sorts the offending keys.
- **Writing the credit's currency from the request** — rejected: an operator
  would be able to book money in a currency the subscription does not use.
- **Reading the inbox row inside the mutation's transaction** — rejected: the
  projection commits on its own session, so the read would answer the stale
  `processResult` (measured while wiring the route).
