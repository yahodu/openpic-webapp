# ADR-1020 — OP-175 the derived selfie rejection reason and its published notification (RED)

- Status: Accepted (RED pin)
- Date: 2026-12-06
- Card: `t_338c89e5` (TEST/RED) → `t_0628ce2a` (GREEN), lane OP-175
- Branch: `OP-175-task-selfie-rejection-reason` (worktree
  `.worktrees/OP-175-selfie-rejection-reason`, off `origin/main` `1ffc1fae`)
- Worktree: `/root/openpic/openpic-webapp/.worktrees/OP-175-selfie-rejection-reason`
- Number: **pool draw `1020`** from the `unallocated (future lanes)` pool
  (ADR-0300 §11 item 18; the `0300`–`0319` block is exhausted). At this base the
  four pool-mirror cells read `1019`, but `1019` is held by the in-flight
  `ADR-1019-op150-dsr-queue-and-counted-execution-red.md` (PR #1085, head
  `329ff866`), and `git rev-list --objects --all | grep ADR-102` finds no
  `1020`. They advance to **`1021`**; no cell is lowered.
- **Consumers:** `apps/web/src/test/unit/worker-report-selfie-rejection-reason.test.ts`
  and `apps/web/src/test/integration/selfie-rejection-reason.test.ts`. The
  symbols the GREEN owes: `selfieRejectionReason` exported from
  `apps/web/src/server/internal/worker-report.ts`, and the report route's use of
  one computed value for both the `$set` and the announcement
  (`apps/web/src/app/api/v1/internal/worker/report/route.ts`).
- References: contract §10.3.2, §10.3.3, §6.4; schema §16.4/§18.2/§19.1;
  design §4.8; **openpic-worker ADR-0026** (the worker half).
- Amends: none. Changes no production file.

## Context

`POST /api/v1/internal/worker/report` publishes `attendee.selfie.rejected` with
`reason: row.quality?.rejectionReason ?? null` (`report/route.ts:310`), but the
selfie arm's `$set` writes only `quality.faceCount` and `quality.accepted`
(`:234-239`). The worker is forbidden to write `selfies.quality` (§1.2 of the
worker's conventions), so on every rejection published from a worker report the
`reason` is `null` today: the story's "a bad photo is refused **with a reason**"
is not delivered end to end.

Two independent facts make this a real defect rather than a cosmetic one:

1. **The reason is the only attendee-facing vocabulary.** §16.4 fixes
   `quality.rejectionReason` as a stable code, and §6.4 renders its copy through
   `REJECTION_DETAILS` (`status-detail.ts:60-79`). A `null` reason makes every
   refusal fall back to `processing_failed` ("We couldn't process your photo"),
   which tells the attendee nothing they can act on.
2. **The payload is built from a stale read.** The `row` the announcement reads
   was fetched at `:144`, before the `$set` at `:234-239`. An implementation
   that only extends the `$set` therefore stores the reason and still publishes
   `null` — a partial fix that passes any assertion made only against the
   stored row.

openpic-worker ADR-0026 settles the contract: a quality refusal is a terminal
`quality_rejected` failure carrying `quality: {faceCount, accepted: false}`, and
the **server** derives `selfies.quality.rejectionReason` from those two facts.
This record pins that derivation; it invents no new decision.

## Decision

**D1 — the derivation is a pure export in the reducer's module.** One function
beside `reduceReportItem`:

```ts
selfieRejectionReason(
  quality: { faceCount: number; accepted: boolean } | undefined
): "no_face_detected" | "multiple_faces" | "low_quality" | null;
```

| reported `quality`                  | derived reason      |
| ----------------------------------- | ------------------- |
| `{faceCount: 0, accepted: false}`   | `no_face_detected`  |
| `{faceCount: > 1, accepted: false}` | `multiple_faces`    |
| `{faceCount: 1, accepted: false}`   | `low_quality`       |
| `{faceCount: 1, accepted: true}`    | `null` (no refusal) |
| `undefined` (no quality block)      | `null` (no refusal) |

The `> 1` rule is pinned at both `2` and `5`, because it is a threshold rather
than a single case.

**D2 — the vocabulary is closed, and it is §6.4's.** The three strings are
already the keys of `REJECTION_DETAILS`; the pin asserts each derived reason
round-trips through `resolveStatus({status: "failed", rejectionReason})` to its
**own** `statusDetail.code`. A fourth string would fall back to
`processing_failed` and red the pin, so the derivation cannot invent a code or
change §6.4 copy. `status-detail.ts` and its spec are untouched.

**D3 — the reason reads the quality block, never `error.code`.** The function's
whole input is the quality block, which the unit pin states as its arity, and the
integration pack adds the disagreeing row (`quality: {0, false}` reported with
`error.code: "liveness_failed"` still derives `no_face_detected`). The worker's
`quality_rejected` string must never become an attendee-facing reason.

**D4 — one computed value serves both writes.** The integration rows assert the
stored `quality.rejectionReason` **and** the published payload's `reason`, each
driven through the route with no `quality.rejectionReason` seeded by hand. These
are two different reads of the same fact, and the announcement is the one that
carries the stale-read bug (Context 2).

**D5 — a liveness failure carries no quality reason.** `{faceCount: 1, accepted:
true}` with `error.code: "liveness_failed"` stores the accepted block verbatim
and publishes `reason: null`, because §6.4 renders that failure from
`processing.lastError.code`. Deriving `low_quality` there would replace the
correct copy with the wrong one.

**D6 — nothing is derived for an item that never reported a quality block.** A
terminal `download_failed` (its retry budget spent in the fixture, since a
retryable failure at attempts < max is a `queued` retry that announces nothing)
publishes `reason: null` and writes no reason.

## Evidence (measured on this branch, base `1ffc1fae`)

- Honest RED, unit: `Tests 7 failed | 3 passed (10)` — `TypeError:
selfieRejectionReason is not a function` on the six table rows plus the arity
  pin; the three U2 rows pass because they only read the shipped
  `resolveStatus`.
- Honest RED, integration: `Tests 4 failed | 2 passed (6)`. The three
  derivation rows red at
  `expected { accepted: false, faceCount: 0 } to match object {…, rejectionReason: "no_face_detected"}`
  and the disagreeing row at `expected undefined to be 'no_face_detected'`. The
  two negative rows are **green on arrival** (the trunk already writes nothing
  and publishes `null` for them); they are characterization pins for the GREEN.
- Full unit suite: `Test Files 1 failed | 240 passed (241)`, `Tests 7 failed |
4318 passed | 3 skipped (4328)` — only the new file.
- Probe A (satisfiability and signature): a throwaway correct
  `selfieRejectionReason` in `worker-report.ts` gave unit `10 passed (10)` and
  `tsc -p apps/web/tsconfig.json --noEmit` exit 0; deleted afterwards
  (`sha256 63985a5c…5ead3f` restored byte-identically).
- Probe B (the stale read is load-bearing): a throwaway near-fix that computes
  the reason for the `$set` only — the classic partial fix — reds the four
  derivation rows at `expected null to be 'no_face_detected'` / `'multiple_faces'`
  / `'low_quality'`, i.e. at the **payload** assertion, exactly the defect the
  card exists to catch. Deleted afterwards (`sha256 373d9cf8…f39a81a27`
  restored byte-identically).
- `eslint` 0 on both new files and `prettier --check` clean; in the honest RED
  state `pnpm typecheck` reports exactly one error,
  `TS2305 … has no exported member 'selfieRejectionReason'`, which is the
  missing GREEN symbol.

## Out of scope (recorded, not hidden)

- The `docs/API Contract.md` §10.3.3 amendment (the `quality_rejected` row) is
  the GREEN card's acceptance item; this record edits no contract text.
- No worker→server field is added: the wire carries `quality.faceCount` and
  `quality.accepted` only.
- No §6.4 copy, `REJECTION_DETAILS` entry or `status-detail.ts` change.
- The `me` route's rendering of the reason is already pinned by
  `attendee-status-detail.test.ts`; it is not re-pinned here.
