# ADR-0290 — clear main's 19 Dependabot alerts with four range-scoped `overrides:` entries, without bumping a direct dependency

- **Status:** Accepted · **Date:** 2026-12-07
- **Card:** OP-101 follow-up (SECURITY/DEPS) `t_fd239f29` · **Branch:** `OP-101-task-bump-advisories` · **Worktree:** `/root/openpic/openpic-webapp/.worktrees/t_fd239f29`
- **Lane:** OP-101 CI lane-shape, reserved range `0280`–`0299` · **Consumes:** `0290`
- **Relates to:** [ADR-0301](ADR-0301-ci-audit-dev-vs-prod-scope.md) (the `audit`/`audit-dev` split that makes a dev-scope advisory invisible to the blocking gate — the reason these alerts went unowned), [ADR-0313](ADR-0313-audit-dev-check-run-non-failing.md) (the `audit-dev` job's check-run concludes `success`, so these advisories were reported but never chased), [ADR-0300](ADR-0300-adr-number-range-allocation-policy.md) (range allocation)
- **Schema:** n/a · **Contract:** n/a (lockfile + workspace overrides only; no application code, no test change)

## Context

Measured on `main` at `391f7758`; re-counted 2026-12-07 from
`gh api repos/yahodu/openpic-webapp/dependabot/alerts?state=fixed`, filtered to
this change's fix window (`14:55:52Z`–`14:55:54Z`): **19 alerts** — 1 critical,
10 high, 8 medium — against four package names. All but
`follow-redirects` are `development` scope, and `pnpm audit --prod
--audit-level=moderate` was already green. Per ADR-0301 the dev toolchain is
audited by the non-blocking `audit-dev` job, and per ADR-0313 that job's
check-run concludes `success` whatever it prints. So no gate on this repository
would ever have raised a red for these 14 advisories: they were reported and
left unowned. This record closes them by remediation, not by widening a gate —
ADR-0301's split stays exactly as it is.

The vulnerable resolutions and the fix each needs:

| package             | resolved | vulnerable range               | first patched       | alert scope |
| ------------------- | -------- | ------------------------------ | ------------------- | ----------- |
| `cross-spawn`       | `7.0.6`  | `< 7.1.0` (×2), `< 7.1.1` (×1) | `7.1.0` / `7.1.1`   | development |
| `follow-redirects`  | `1.16.1` | `>= 1.16.0 <= 1.16.1`          | `1.16.2`            | runtime     |
| `undici` (6.x line) | `6.29.0` | `< 6.29.1` (×5)                | `6.29.1`            | development |
| `undici` (7.x line) | `7.30.0` | `< 7.30.1` (×8)                | `7.30.1`            | development |
| `minimatch`         | `10.2.6` | `< 11.0.1`, `<= 11.0.7`        | `11.0.1` / `11.0.8` | development |

Three properties of the tree decide the shape of the fix:

- **Every parent range already admits a patched version** for `cross-spawn`
  (`eslint`, `execa` at `^7.0.x`), `undici` (`@actions/http-client` at
  `^6.23.0`, `@semantic-release/github` at `^7.0.0`) and `follow-redirects`
  (`mongodb-memory-server-core` at `^1.15.6`). Only the pinned lockfile entry
  was stale, so a lockfile refresh alone would clear those 17 alerts — but a
  refresh is not sticky: the next unrelated `pnpm install` that re-resolves a
  parent re-pins the same vulnerable version and the alert returns.
- **`minimatch` is different.** The whole `10.x` line is vulnerable (patched at
  `11.0.1`, then again at `11.0.8`), so no in-range update exists.
  `@typescript-eslint/typescript-estree@8.71.0` pins `minimatch@^10.2.2`.
- **The obvious way to get `minimatch` 11 is a lint break.** Raising the direct
  `typescript-eslint` devDependency to the release that admits `minimatch@^11`
  (`8.74.0`) was measured on this head: `pnpm lint` fails with **23 errors**
  (`@typescript-eslint/no-deprecated` on the Mongo `message` option,
  `@typescript-eslint/no-unsafe-class-instance-assignment` on `WriteConcern`
  and `ClientSession` literals) in pre-existing application code. Clearing those
  is 23 unrelated source edits, which is neither this card's scope nor a
  behaviour-preserving change.

## Decision

**Pin the four patched resolutions in `pnpm-workspace.yaml` `overrides:`,
each keyed to the vulnerable range it replaces, and scope the one
out-of-range jump (`minimatch`) to its single parent.** One lockfile commit,
`pnpm-lock.yaml` plus `pnpm-workspace.yaml`; `package.json` is untouched and no
direct dependency changes major or minor.

```
follow-redirects@<1.16.2: "^1.16.2"          # -> 1.16.3
cross-spawn@<7.1.1: "7.1.2"
undici@>=6.0.0 <6.29.1: "6.29.2"
undici@>=7.0.0 <7.30.1: "7.30.5"
"@typescript-eslint/typescript-estree>minimatch": "11.0.10"
```

Range-keyed override entries, not a bare refresh, because the override is what
makes the resolution survive the next re-resolve: the advisory cannot come back
while the entry is present, and the entry names the advisory it replaces so it
can be deleted when upstream catches up.

Two lines for `undici`, each keyed to its own major's vulnerable window, so the
6.x and 7.x trees cannot be collapsed onto one version and a future 8.x (or a
4.x/5.x parent) is not force-majored by a range that would match it.

`minimatch` is scoped to `@typescript-eslint/typescript-estree>` so eslint's own
`minimatch@3.1.5` (not vulnerable, and a different major API) is untouched. The
parent uses only `minimatch(filePath, pattern, { dot: true })`, which `11.x`
still exports with the same signature; `pnpm lint`, `pnpm typecheck` and the
unit suite exercise that path and stay green.

## Consequences

- `pnpm audit --audit-level=moderate` and `pnpm audit --prod
--audit-level=moderate` both read **`No known vulnerabilities found`** on the
  head, and all 19 Dependabot alerts are closed by the resolution rather than
  dismissed, so the repository carries no suppression reason to review later.
- `typescript-eslint` stays at `8.71.0`; the 23 new rule findings that `8.74.0`
  surfaces are deferred to a lint-cleanup card, not hidden. The `minimatch`
  override carries the removal condition in its comment: delete it when
  `typescript-eslint` ships a range that admits `11.x`.
- The override block grows by five entries whose lifecycle is "delete when the
  parent bumps", the same shape as the `postcss`, `handlebars`, `vite` and
  `follow-redirects` entries already there. That debt is the price of a
  reproducible lockfile; a bare `pnpm update` leaves no record of why a version
  was chosen and regresses on the next re-resolve.
- `minimatch@11.0.10` brings one new transitive package,
  `@isaacs/nonrecursive-glob-match@1.1.0` (a small package by the same author),
  and raises its own node floor to `20 || >=22`, which stays inside the
  repository's `>=22.12.0`. Both are visible in the lockfile diff, and neither
  is used by code this repository calls directly.
- Evidence on the head: unit `4514 passed / 3 skipped`, integration
  `2280 passed`, `pnpm lint` 0 errors (269 warnings, unchanged), `pnpm
typecheck` clean, `pnpm format:check` clean.

## Alternatives

- **`pnpm update` with no override.** Clears 17 of 19 alerts today and cannot
  clear `minimatch` at all; the entries drift back on the next re-resolve of a
  parent, so the card would be re-opened by Dependabot each time.
- **Raise `typescript-eslint` to `8.74.0`.** Gets `minimatch@^11` from upstream
  honestly and removes the need for a parent-scoped override, but reddens
  `pnpm lint` with 23 errors in unrelated code (measured, above). Rejected as
  scope creep on a dependency-only card.
- **Add the advisories to `audit.ignore`.** Green for the wrong reason: the
  vulnerable code stays installed and the suppression needs a written reason
  that will outlive the people who wrote it. `audit.ignore` stays reserved for
  the no-fix-exists case it already documents (`picomatch`).
- **Make dev-scope advisories block again.** Reverses ADR-0301/ADR-0313 and
  re-creates the endless lockfile chase that record exists to stop.
