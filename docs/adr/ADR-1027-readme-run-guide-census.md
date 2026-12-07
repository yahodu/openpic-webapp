# ADR-1027 — The README is the run book, and its environment census is a test

- Status: Accepted
- Date: 2026-12-07
- Card: `t_143e1c83` (documentation task — "industry standard README, with the
  instructions to run the application, especially the environment variables")
- Branch: `OP-101-task-readme-run-guide` (worktree
  `/root/openpic/openpic-webapp/.worktrees/t_143e1c83`)
- Number: **Consumes: `1027`** — a **pool draw**, because the card body carries no
  `Consumes` line and the `board-wide / process` block `0300`–`0319` is exhausted
  (ADR-0300 §11 item 18). At this base the four pool-mirror cells read `1027`
  (`board-wide / process`, `OP-129 attendee identity lane`, `OP-136 jobs lane`,
  `unallocated (future lanes)`); this record advances all four to `1028`, and no
  cell is lowered. The four-source sweep is printed on the card as its allocation
  comment.
- References: `README.md`, `.env.example`, `package.json`,
  `apps/web/src/server/config/env.ts`, `apps/web/vercel.json`, `scripts/check-env.ts`,
  `docs/Configuration.md`, `apps/web/src/test/unit/readme-run-guide.test.ts`,
  `apps/web/src/test/unit/readme-badges.test.ts`, ADR-0300 (the allocation policy,
  §13 pool draws), ADR-0991 (the licence the README's footer points at), ADR-0993
  (the README badge pins, the precedent for a textbook guard), ADR-0998 (selector
  vocabulary)
- Amends: none. Changes no production file; the only executable artifact is one
  unit spec.
- **Consumers:** `apps/web/src/test/unit/readme-run-guide.test.ts`

## Context

The README was a good overview and an incomplete run book. It described the three
planes, the stack and the feature set, and its "Configuration" section deferred
the whole variable list to `docs/Configuration.md`: 44 of the 52 keys in
`.env.example` appeared nowhere in it, so a reader who followed the README alone
met `SESSION_TTL_SECONDS`, `MONGODB_MAX_POOL_SIZE`, every `STORAGE_*` name and the
whole `CASHFREE_*` set for the first time in a stack trace. Two sections a reader
looks for by name were missing entirely — troubleshooting and deployment — and the
one sentence that describes the boot contract named four variables and then said
"and the five signing secrets", leaving five keys unstated.

The task asked for the industry-standard skeleton and, explicitly, for the
instructions that let a person or an agent run the application later without
reconstructing them: the environment variables above all. `docs/CONVENTIONS.md`
§10 places this repository's own documents above generic advice, so the question
was not only what to write but what keeps what is written true. A README is the
one artifact with no compiler: a variable added to `.env.example` and never
documented, a script renamed under a README that still prints the old name, a link
to a document that moved — none of those break a build, so nothing catches them.
The badge strip already had that treatment (ADR-0993): a characterization spec
reads the real `README.md` and reds when it drifts. This record extends the same
treatment to the run guide.

## Decision

**D1 — the README carries the run guide itself, not a pointer to it.** It keeps
the overview it had and gains the four sections a repository of this shape is
expected to carry: a configuration section that states the boot contract and the
complete variable set, a troubleshooting table keyed by the message the reader
actually sees, a deployment section that names the production-only requirements,
and an agent section that turns "the gates are commands" into the command list.

**D2 — `.env.example` is the single source of truth for the variable set, and the
census runs in both directions.** Every key the example file carries must appear
in the README, and the Configuration section must name no `SCREAMING_SNAKE` token
the example file does not carry. The second half is not pedantry: a guide that
invents a variable sends the reader to set something the process never reads, and
the only way to notice is to compare the two artifacts mechanically. The census
reads backticked tokens because that is how this documentation always writes a
variable name, and it is scoped to the Configuration section so prose elsewhere
cannot supply a false positive.

**D3 — the boot contract is checked against the validator, never copied.** A
copy of `.env.example` must validate through the real `getConfig()`, and the set
of variables whose _absence_ refuses to boot — measured by removing each key in
turn and re-importing the module, because `env.ts` caches its first parse — must
equal the set named in the README's `Required to boot` bullet. A hand-copied list
would be the first thing to rot; this way the README's sentence is a claim about
`config/env.ts` that the suite re-derives on every run.

**D4 — the commands, the order, the prerequisites and the links are facts read
from the tree.** Every `pnpm <name>` the guide prints must resolve to a script in
the root `package.json` or a package-manager builtin; the quickstart's steps must
appear in the order that actually produces a server (install, create the indexes,
start, read the health endpoint); the Node.js and pnpm versions must match
`engines.node` and `packageManager`; every repository-relative link target must
exist. Direction matters in each case: adding a script is free, while removing one
the README still prints is a red — which is exactly the drift a reader hits.

**D5 — the full reference is collapsed, the contract is visible.** The 52-row
variable table lives inside a `<details>` element, grouped by concern (core,
database, signing, logging, rate limiting, storage, queue, payments, messaging),
because a 52-row table at the top of the section crowds out the paragraph that
matters. What stays visible is the part a reader must not miss: what refuses to
boot, what each `APP_ENV` adds, which credentials each provider selector makes
mandatory, and the two phase flags whose only accepted value is `true`.

**D6 — the guards are characterization pins over the real tree, not fixtures.**
The spec reads `README.md`, `.env.example`, `package.json` and the file system.
It is green on a correct tree and reds only on drift, and it never touches the
network, so the `unit` project stays hermetic.

## Consequences

- The README is now the complete run book: a fresh clone plus this document
  reaches a serving API, and an agent reaches the same state from the "Working as
  an agent" section without reading `AGENTS.md` first.
- Adding a variable to `.env.example` without naming it in the README is a red
  unit test rather than an undocumented knob. That coupling is the point, and it
  is the same class of coupling the badge pins already carry.
- The variable reference now exists twice — in the README and in
  `docs/Configuration.md` — with `.env.example` as the tie-breaker. The census
  holds the README to the example file; the longer prose (renamed keys, the
  production checklist, the test-process variables) stays in `docs/Configuration.md`,
  which remains the deeper reference.
- The troubleshooting and deployment sections are prose that no test can verify.
  They are written from measured messages (`Transaction numbers are only allowed
on a replica set member or mongos`, `Invalid application configuration: …`) and
  from the repository's own wiring (`apps/web/vercel.json`, `scripts/check-env.ts`),
  but a message that a driver release rewords would leave a stale row here; that
  is a review-time obligation, not a mechanised one.
- Measured on this branch at the trunk base `a43c9a5c`, before the README rewrite:
  `Tests 4 failed | 5 passed (9)` — the census (44 keys unnamed), the boot bullet
  (4 of the 9 required keys stated), and the two missing section headings. After
  the rewrite the same file is `9 passed (9)`, and `prettier --check`, `eslint`
  and `tsc -p apps/web/tsconfig.json` are clean.

## Deviations from the referenced skill

The card pointed at the `hybridlabor-api/github-repo` skill. Its skeleton was
followed where it agrees with this repository, and four items were deliberately
not applied, because `docs/CONVENTIONS.md` §10 places this repository's contracts
above generic guidance and because each item would add an artifact nothing here
maintains:

- **Topology sketch image.** The skill asks for a raster or SVG sketch above the
  badges. This README renders the topology as a `mermaid` block instead: it is
  the same three-plane map, it re-renders from source, and it cannot drift from
  the text the way a committed binary does. `docs/Diagrams.md` carries the full
  component map.
- **Language switcher / translated READMEs.** The repository is single-language
  and proprietary; a switcher would advertise translations that do not exist.
- **The `.openwiki/` handshake.** This repository's equivalent is `docs/` plus the
  ADR ledger, both of which the README already links.
- **CI and publish workflow templates.** `.github/workflows` already carries nine
  workflows, six of them gating or publishing; the templates would duplicate and
  contradict them. The README documents the live set instead.

The skill's sanitization rules _were_ applied: the rewrite adds no absolute path,
no secret, no foreign repository name, and no build artifact, and every variable
value it prints comes from `.env.example`, which holds development placeholders
only.

## Alternatives rejected

- **(b) Keep the configuration section as a pointer to `docs/Configuration.md`.**
  Rejected: it is the status quo the card was raised against, and it makes the
  README insufficient exactly where the task says it must be sufficient. A reader
  who has to open a second file to learn that `MONGODB_URI` needs a replica set
  has already lost the run.
- **(c) Paste `docs/Configuration.md` into the README.** Rejected: two full
  references with different audiences would diverge silently, and the longer file
  carries material (retired key names, the test-process table, the production
  checklist) that does not belong in a front door.
- **(d) Assert the README against hand-copied strings in the spec.** Rejected: it
  inverts the provenance. The test would then be the source of truth for what a
  variable is called, and a real change in `env.ts` would leave both artifacts
  wrong together. Reading `.env.example` and `package.json` keeps the code the
  source and the document the claim.
- **(e) No guard at all — rely on review.** Rejected on this repository's own
  evidence: the badge strip's two regressions were measured green on the trunk
  before ADR-0993 pinned them, and an undocumented variable is invisible in a
  diff that only adds a line to `.env.example`.
- **(f) Mint a second README document (`docs/README.run.md`) and link it.**
  Rejected: the card asks for one README that contains the instructions, and a
  second front door is the fragmentation the task is complaining about.
