# ADR-1022 — OP-151 audit log browser and platform settings management (GREEN)

- Status: Accepted (GREEN implementation)
- Date: 2026-12-06
- Card: `t_979d7fdf` (GREEN of RED `t_352ca525`), lane `7-Admin`, epic `Admin Ops`
- Branch: `OP-151-task-audit-log-browser-and-platform-settings-red`
  (worktree `/root/openpic/openpic-webapp/.worktrees/t_352ca525`)
- Number: **pool draw `1022`** — the `0300`–`0319` block is exhausted and, on this
  branch, the four pool-mirror cells read `1022`; they advance to `1023`, no cell
  is lowered (ADR-0300 §11).
- **Pins satisfied:** `apps/web/src/test/unit/platform-settings-patch.test.ts`
  (23), `apps/web/src/test/integration/admin-platform-settings.test.ts` (10),
  `apps/web/src/test/integration/admin-audit-logs.test.ts` (10),
  `apps/web/src/test/integration/admin-audit-log-registry.test.ts` (3) and the
  `admin-platform-settings.spec.ts` journey. No test, fixture, factory, helper or
  mock was edited.
- References: contract §9.9, §9.10, §9.1, §0.6, §0.8, §0.10, §7.2, Appendix A.2;
  schema §20.2, §20.4, §22
- Amends: implements ADR-1021; appends the `setting_out_of_range` code to the
  admin error family (append-only).

## Context

ADR-1021 states the two sentences this lane implements and the nine decisions the
pins encode. This record notes only the choices the GREEN had to make where the
pins left room, and the one thing that was genuinely absent from the trunk: the
`setting_out_of_range` transport.

## Decision

**D1 — the pure module owns the merge, the guards and the audit diff.**
`apps/web/src/server/admin/platform-settings-patch.ts` exports
`mergePlatformSettingsPatch` and `platformSettingsETag` (the tested surface) plus
`platformSettingsValues` and `settingsChangeSnapshot`, so the route is wiring and
the changed-leaf arithmetic is testable without a database. The bounds check and
the reminder-schedule check run on the **merged** document before the whole-document
Zod parse, so `422 setting_out_of_range` wins over `validation_failed` for exactly
the four guarded keys and the schedule — Appendix A.2's details, not Zod's
`too_big`.

**D2 — the unknown-key check walks the schema shape, not the patch.** A Zod object
strips an unknown key, so `dunning.maxChargeRetrys` would answer `200` unchanged.
The walk descends through plain objects (unwrapping `.default(...)`) and reports
the dotted path. An array is a leaf — replaced wholesale, never merged.

**D3 — the stamps are refused by name.** `_id`, `updatedAt`, `updatedByUserId`
produce `validation_failed` with the key as the path. `reason` is removed by the
route before the merge, because the wrapper validates it (§9.1) and it is not a
settings key.

**D4 — the settings write is one conditional update.** The route reads the row,
compares `If-Match` against `platformSettingsETag(stored.updatedAt)` (428 without
the header, 412 with `details.currentETag` on a stale one), and then writes with
`findOneAndUpdate({_id, updatedAt})`. A lost race (null result) re-reads the row
and answers `etag_mismatch` with the fresh tag, so two racing writers can never
both answer `200`.

**D5 — `GET` seeds through the shipped create-only seed.** The admin read calls
`seedPlatformSettings` (upsert `$setOnInsert`), so the first read on an empty
database writes the documented defaults once and every later read answers their
tag. `docs/openapi.json` is regenerated from the registry.

**D6 — the audit row names `pipeline`/`settings`.** §20.2 has no `settings` target
kind and I4 does not pin the target, so the settings singleton is audited as
`{kind: "pipeline", id: "settings"}` — the kind §20.2 already uses for
operational configuration. `before`/`after` carry only the changed dotted leaves.

**D7 — the reader serves `null` for an absent `tenantId`/`reason`.** A
platform-level row carries no `tenantId`; the wire shape makes that explicit
rather than omitting the key, and `id` replaces `_id`. The four §20.2 compound
indexes are added to `INDEX_SPECS`; `expireAt` is still served by the TTL index
and is not in the payload.

**D8 — `setting_out_of_range` is appended to `ADMIN_ERROR_CODES`.** Appendix A.2
documents it; the contracts enum and `ADMIN_ERROR_TRANSPORT` did not carry it, so
throwing it answered `500`. It is appended (never reordered) with a `422`
non-retryable transport row.

## Measurement

- Focused pins: 23 of 23 unit cases and 23 of 23 integration cases (the two route
  suites and the registry suite); no test, fixture, helper or mock was edited.
- Full suites on this branch: 243 unit files (4 372 cases passing, 3 skipped) and
  205 integration files (2 213 cases passing).
- `tsc` exit 0; `eslint` 0 errors on the touched files; `prettier --check` clean;
  `docs/openapi.json` regenerated and the `openapi-document` drift gate green.

## Residuals

- Cross-instance cache propagation is still the 60 s TTL plus the handling
  instance's invalidate (ADR-1021 D6); a single process cannot observe more.
- `PATCH` against an absent singleton answers `404`: `GET` seeds, and no pin
  exercises a patch-first flow.
- `face.activeSpaceKey` is patchable here; §9.6's guarded promotion remains the
  intended path for a model switch (ADR-1021, out of scope).
