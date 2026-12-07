# ADR-1023 — OP-152 admin platform analytics dashboard endpoints (RED)

- Status: Accepted (RED pin)
- Date: 2026-12-06
- Card: `t_0e597f4f` (RED) → `t_810956d8` (GREEN), lane `7-Admin`, epic `Admin Analytics`
- Branch: `wt/t_0e597f4f` (worktree `/root/openpic/openpic-webapp/.worktrees/t_0e597f4f`)
- Number: **pool draw `1023`** from the `unallocated (future lanes)` pool
  (ADR-0300 §11 item 18; the `0300`–`0319` block is exhausted and `1022` is
  ADR-1022's). At this base the four pool-mirror cells read `1023`; they advance
  to `1024`, no cell is lowered.
- **Consumers:** `apps/web/src/test/integration/admin-analytics-overview.test.ts`,
  `apps/web/src/test/integration/admin-analytics-series.test.ts`, and — added by
  the GREEN — `apps/web/src/server/analytics/platform-metrics.ts`,
  `apps/web/src/server/analytics/platform-delta.ts`,
  `apps/web/src/server/analytics/buckets.ts`,
  `apps/web/src/server/analytics/revenue.ts`,
  `apps/web/src/server/analytics/daily.ts`,
  `apps/web/src/server/jobs/analytics-rollup.ts`,
  `apps/web/src/server/http/route-registry.ts` and the four
  `apps/web/src/app/api/v1/admin/analytics/overview/route.ts`,
  `apps/web/src/app/api/v1/admin/analytics/series/route.ts`,
  `apps/web/src/app/api/v1/admin/analytics/top-tenants/route.ts`,
  `apps/web/src/app/api/v1/admin/analytics/rollup/route.ts` handlers, the four
  §9.11 registry entries and the regenerated `docs/openapi.json`.
- References: contract §9.11, §9.1, §9.7, §4.5, §10.2, §0.6, §0.10, §0.15,
  Appendix A.2; schema §20.1, §14.1, §14.3; ADR-0918 (the IST day window and the
  `platform` scope row), ADR-0924 (revenue in the rollup), ADR-0640 (the tenant
  analytics reading this one extends), ADR-0642, ADR-1021
- Amends: none. Changes no production file, no contract document and no schema.

## Context

The platform dashboard is the first admin screen that is **not** about one
tenant, and the card's acceptance criterion decides its whole shape: _"All
figures come from `analyticsDaily` (plus `subscriptions` for MRR)"_. That is not
a performance note — it is the difference between a dashboard whose latency is a
constant and one whose latency is a function of the largest tenant's image
count. The shipped tenant read already lives by that rule (§4.5, ADR-0642), and
the OP-139 rollup already writes a `platform` scope row per IST day (ADR-0918,
ADR-0924); what is missing is the vocabulary of counters that row carries and the
three reads over it.

Four questions are unresolved by the contract, and each one is a way the
dashboard can be quietly wrong:

- **What does a delta mean when there is nothing to compare against?** A platform
  that is three weeks old has an empty previous window for almost every metric,
  and `(current - 0) / 0` is `Infinity`. Twenty-nine `Infinity %` cells is a
  dashboard nobody reads.
- **Which calendar does a week use?** The rollup buckets on `Asia/Kolkata`
  (ADR-0918 §A5), so a week that straddles a month boundary is two Monday-anchored
  seven-day buckets — not two month-clipped ones, and not a UTC week.
- **What is MRR, exactly?** Only `subscriptions` may be read, so the amount has
  to be on the row; and "active" has to exclude the dunning cohort it sits beside.
- **What is a metric?** A closed enum of additive counters, or free text that a
  typo silently answers with an empty chart?

## Decision

**D1 — one additive metric vocabulary, twenty-nine keys, shared by the rollup,
the wire and the series.** `PLATFORM_ANALYTICS_METRICS` (in
`@/server/analytics/platform-metrics`) is the single list: users (sign-ups,
completed accounts, attendee-only, active), tenants (new), events (created, went
live, ended), images (uploaded, processed, failed), selfies (submitted, matched,
no-match), matches, notifications (sent/delivered/bounced ×
`in_app`/`email`/`sms`/`whatsapp`) and money (collected, refunded). Every key is
a count or an amount, so every reduction over days is a **sum** — which is what
makes I1 ("overview totals equal the sum of the series") expressible at all.
MRR is deliberately **not** in the enum: it is a snapshot of the current state,
not a daily series, and it is served in the overview's `revenue` block.

**D2 — the overview answers `{current, previous, deltaPercent}` per metric, and
the delta is `null` when the previous window is zero.** `comparePeriods` is the
pure seam; `previous` is the same inclusive length immediately before `from`.
`null` is the answer for `previous === 0` **including when `current` is also 0**
(`0 / 0` is equally unreadable), so the client renders "no comparison" instead of
`Infinity %` or `NaN %`. A fall is negative; one decimal place.

**D3 — the series serves one metric at a time and re-buckets in the rollup's own
calendar.** `GET /admin/analytics/series?metric&from&to&granularity` answers
`{dateKey, value}` points. `week` keys are the **Monday** of the IST week,
`month` keys are `YYYY-MM`, `day` keeps the stored keys, and a day with no stored
row is **absent** rather than materialised as zero — the reading ADR-0640 §A9
already fixed for the tenant read, because a synthetic zero day is
indistinguishable from a real zero-activity day. Bucketing an **instant** reads
its Kolkata wall clock first: `2025-12-31T18:30:00Z` is `2026-01-01` in IST and
so lands in January's bucket, which a UTC reading gets wrong.

**D4 — `top-tenants` ranks tenant-scope rows and serves ids only.** The ranking
sums the requested metric over the window per `scope.id`, descending, with
`limit` defaulting to 10 and refused above 50 (`422 validation_failed` naming
`limit`). It serves `{tenantId, value}` and nothing that could name a person
(§0.15).

**D5 — MRR is read from `subscriptions` alone, and only `active` rows count.**
`monthlyRecurringRevenueMinor` sums `amountMinor` for `monthly` rows and
`Math.round(amountMinor / 12)` **per row** for `yearly` ones. Rounding per row is
the decision that matters: "sum the yearlies, divide once" makes MRR depend on
which tenants happened to be sold yearly in the same month (`3 × 100 / 12` is
`25` that way, `24` per row) and cannot be reconciled against the invoice list. A
`past_due` row still owes money but is not recurring revenue, so it is excluded
from MRR and served as its own cohort; `downgraded` is on the free tier,
`cancelled`/`expired` are terminal and `incomplete` never charged. Any cycle other
than `monthly`/`yearly` contributes `0` — schema §14.1 sells no third cycle, so a
third value is a data defect and inventing a conversion would hide it.

**Consequence the GREEN must implement, not discover at test time:** §14.3's row
carries `priceKey`, `currency` and `billingCycle` but **no amount**, so D5 plus
I5 (only `analyticsDaily` and `subscriptions` are read) means the sold
`amountMinor` has to be denormalised onto the subscription row at mint. A read
path that joins `plans` for the price reds I5 with
`expected [ 'plans' ] to deeply equal []`.

**D6 — the read path is pinned as a negative, so auth plumbing cannot cause a
false red.** I5 records which collections the request's `find`/`findOne`/
`aggregate`/`countDocuments` calls touch (the spies call through, so the answer
is the real one) and asserts (a) `analyticsDaily` and `subscriptions` are present
and (b) **none** of `events`, `event_images`, `selfies`, `face_matches`,
`domain_events`, `notification_dispatches`, `billing_transactions`, `plans`,
`tenants`, `attendee_event_profiles`, `media_assets` or `audit_logs` is. An
allowlist would have been stricter and wrong: the admin label itself reads
`userProfiles`/`session` through Better Auth, and a pin that reds on the auth
stage teaches the wrong lesson. Probed by adding one `find` on `events` to the
overview, which reds with `expected [ 'events' ] to deeply equal []`.

**D7 — money is integer minor units with `currency: "INR"` beside it.** Every
`*Minor` metric and `revenue.mrrMinor` is an integer; a float amount is a defect,
not a rounding opportunity.

**D8 — the overview is privately cacheable for a minute, and its ETag moves when
the data does.** The read answers `cache-control: private, max-age=60` (over the
pipeline's default `no-store`) and an `etag` that is stable for the same window
and changes when a later day lands. The exact tag input is the GREEN's choice
(max `dateKey` plus the last `computedAt` is the natural one); only the two
observable properties are pinned, because `reconciledAt` — the field the card
names — does not exist on a §20.1 row.

**D9 — the range and parameter refusals reuse the shipped vocabulary.** The
shipped `validateAnalyticsRange` is the bound (366 inclusive days →
`422 range_too_large` with `details.maxDays`), and an unknown metric, an unknown
granularity and an out-of-range `limit` are `422 validation_failed` with
`details.fields[].path` naming the parameter (Appendix A.2's shape). A blank
`granularity=` means absent (`day`), the convention every other admin query
parameter follows.

**D10 — E1 needs an admin-triggered rollup, and that is a new production
surface.** The journey the card asks for — "an admin with 2FA runs the rollup for
a seeded date, then GET overview reflects it" — has no expressible caller today:
the cron route is guarded by `CRON_SECRET`, which the e2e launcher mints per run
and keeps out of the spec (`internal-cron.spec.ts` pins that a wrong secret is
`401`). E1 therefore pins `POST /api/v1/admin/analytics/rollup?date=YYYY-MM-DD`
(admin + 2FA, `reason` required, one `admin.analytics.rolled_up` audit row),
which runs the shipped `analyticsRollupJob` for that day and answers its §10.2
`CronResult`. Without it the card's e2e is not writable at all.

## Assumptions (resolved unilaterally, flagged for the GREEN)

- **The previous window is the same inclusive length, ending the day before
  `from`** (`2026-01-01`–`2026-02-09` ⇒ `2025-11-22`–`2025-12-31`). Half-open
  or "same calendar month" readings both exist in the wild; equal-length is the
  only one that makes the percentage comparable.
- **MRR excludes `past_due`.** It is the cohort the revenue block reports
  separately, so neither number double-counts it and the two together answer
  "what is recurring" and "what is at risk".
- **Rounding is per row, `Math.round`.** Pinned by a case where the two readings
  differ (`3 × yearly 100` ⇒ `24`), so the choice cannot be changed silently.
- **`tenants.byPlan`/`byStatus` count subscription rows,** not tenants: schema
  §14.3 makes a free tenant the **absence** of a row, so a tenant with no
  subscription appears in neither map. Pinning "free = count of tenants without a
  row" would need the `tenants` collection, which I5 forbids.
- **`usersActive` is summed across days.** There is no identity set in a daily
  rollup to intersect, which is exactly the reading ADR-0640 §A4 fixed for
  `uniqueAttendees`; the total is "active-user-days", and the ADR says so rather
  than pretending otherwise.
- **Notification channels are the four `ResolvedChannel` values**
  (`in_app`, `email`, `sms`, `whatsapp`), not the three template channel groups.
- **`metric` is required.** A series has to name what it plots, so `null` and
  `""` are refusals, not defaults.
- **The overview's `note` is the shipped caveat** ("Rolled up nightly. Today's
  figures are partial."), the same string §4.5's worked body carries.
- **`admin.analytics.viewed` is not pinned.** The security note asks for a debug
  line; the card's test list does not, and asserting a log line would pin the
  logger rather than the behaviour.

## Measurement

Measured at base `430f3110` with this diff applied:

- **Honest RED at the cut:** the four unit specs fail with `Cannot find package
'@/server/analytics/{buckets,platform-delta,platform-metrics,revenue}'`; the
  two integration specs fail with `Cannot find package
'@/app/api/v1/admin/analytics/{overview,series}/route'`. `tsc` reports exactly
  one `TS2307` per missing module it reaches.
- **Satisfiability proved with a throwaway near-fix** (seven modules — the four
  pure ones plus the three routes — all deleted before handoff;
  `git status --short` holds only the eight new test files): `tsc -p
apps/web/tsconfig.json --noEmit` exit 0, `unit` 4 files / 119 passed,
  `integration` 2 files / 36 passed.
- **Load-bearing probe:** adding one `find({})` on `events` to the overview's
  handler reds I5 with `AssertionError: expected [ 'events' ] to deeply equal []`
  and leaves the other 35 integration cases green — the pin measures the read
  path, not the route's existence.
- **`eslint` 0 problems (0 warnings) and `prettier --check` clean** on the eight
  new files; the fixtures build their metrics block with `Object.fromEntries` so
  the `security/detect-object-injection` warning class is avoided rather than
  suppressed.
- **The Playwright journey is discoverable but not executable** on a RED branch:
  `npx playwright test -c apps/web/playwright.config.ts --list -g "a 2FA admin
runs the rollup"` resolves one test, and `next build` typechecks the whole
  graph, so a tree missing the four modules cannot produce a standalone server.
  The GREEN's PR is where the journey runs (the RED-by-design rule ADR-1021
  records).

## Out of scope (recorded for the GREEN)

- **Which collection each new counter is rolled from.** The card's §4 says
  "extend the OP-139 rollup to write every platform metric listed here" and that
  is the GREEN's mapping to make; only `eventsCreated` is exercised end to end
  (E1 seeds one published event, runs the rollup and reads the total back),
  because it is the one counter the shipped rollup already writes.
- **The registry entries and `docs/openapi.json`.** Four new routes need
  `admin`/`admin`/`§9.11` entries; the shipped
  `route-registry-conformance` suite reds until they exist, which is the gate
  the GREEN meets, not a pin this card spends cases on.
- **`top-tenants` beyond ranking.** Its metric enum, its `limit` bound and its
  id-only shape are pinned; pagination, tie-breaking beyond "descending value"
  and a "share of total" column are not in the card.
- **The admin UI.** Every case here is an API contract; no React component is
  involved, so no component test is written.
- **A `304` conditional read.** The ETag's stability and movement are pinned; a
  `If-None-Match` short-circuit is not, because the pipeline has no conditional
  `GET` stage today and pinning one would invent a transport behaviour in an
  analytics card.

## GREEN addendum (card `t_810956d8`)

Five implementation choices the RED left open, recorded here so the next card
inherits them rather than re-deciding:

- **The twenty-nine counters ride in a new `platformMetrics` block beside the
  shipped `metrics` block, on every scope row.** OP-139's suite pins the
  platform row's `metrics` to _exactly_ the twelve §20.1 keys, so extending that
  block would red an existing pin. The rollup writes `metrics` (twelve) and
  `platformMetrics` (twenty-nine) from one pass; the reader projects
  `platformMetrics` first and falls back to `metrics`, so a seeded or imported
  row that carries only `metrics` still reads correctly. Tenant and event rows
  carry both blocks too, which is what makes `top-tenants` rank real rollup
  data instead of zeros.
  _Shortcut: the vocabulary lives in a second block until OP-139's key pin
  moves; merging them then is a one-line read change._
- **The rollup's sources for the new counters.** Accounts come from
  `userProfiles` (`createdAt`, `accountCompletedAt`, `primaryTenantId` null),
  active users from a distinct user id over the day's `session` rows, new
  workspaces from `tenants.createdAt`, a went-live/ended event from its own
  `startAt`/`endAt` inside the IST day (not its status, which the sweep may move
  late), delivery and bounce from the dispatch's `deliveredAt`/`failedAt`, a
  matched selfie from its profile appearing among the day's `faceMatches`, and
  collected/refunded money from the ledger row's `kind`. Content counters are
  attributed to their tenant and event; the platform-level facts (accounts,
  sessions, workspaces) increment the platform row only.
- **A day whose only activity is platform-level still writes the platform row.**
  OP-139's rule was "no synthetic all-zero row"; sign-ups on a day with no
  content are real activity, so the existence test is now "any counter moved OR
  any row was scanned".
- **The ETag input is the newest `dateKey` plus that day's `computedAt`** (D8's
  "GREEN's choice"), and `computedAt` in the body is the newest stored
  `computedAt` rather than the request's clock, so two reads of one window agree.
- **The rollup trigger is an audited admin mutation whose audit target is
  `{kind: "pipeline", id: "analytics-rollup"}`** — the job is pipeline work, and
  reusing the existing target vocabulary avoids widening §20.2's kind list for
  one route. The job writes outside the mutation's transaction (idempotent
  upserts), so a failed audit write leaves a complete rollup, never a partial one.

The registry gained four §9.11 entries and `docs/openapi.json` was regenerated;
`docs/API Contract.md` now carries the §9.11 section the conformance suite
requires to exist as a heading.
