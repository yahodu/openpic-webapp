<div align="center">

<!-- The two middle rows are padded to 55 columns with U+00A0: GitHub centres a
     fenced block line by line, so equal-length rows keep the glyphs aligned, and
     Prettier strips ordinary trailing spaces but not no-break ones. -->

```text
  ██████╗ ██████╗ ███████╗███╗   ██╗██████╗ ██╗ ██████╗
 ██╔═══██╗██╔══██╗██╔════╝████╗  ██║██╔══██╗██║██╔════╝
 ██║   ██║██████╔╝█████╗  ██╔██╗ ██║██████╔╝██║██║     
 ██║   ██║██╔═══╝ ██╔══╝  ██║╚██╗██║██╔═══╝ ██║██║     
 ╚██████╔╝██║     ███████╗██║ ╚████║██║     ██║╚██████╗
  ╚═════╝ ╚═╝     ╚══════╝╚═╝  ╚═══╝╚═╝     ╚═╝ ╚═════╝
```

# OpenPic

**The OpenPic API — event photography delivery for organisers and their guests.**

Organisers upload an event's photos; attendees open one link, take a selfie, and
get only their own pictures — at full resolution, watermarked previews, and
downloads under the event's rules.

[![License: Proprietary](https://img.shields.io/badge/license-Proprietary-red.svg)](LICENSE)
[![CI](https://img.shields.io/github/actions/workflow/status/yahodu/openpic-webapp/ci.yml?branch=main&label=CI)](https://github.com/yahodu/openpic-webapp/actions/workflows/ci.yml)
[![Next.js 15](https://img.shields.io/badge/Next.js-15-black.svg)](https://nextjs.org)
[![TypeScript 5](https://img.shields.io/badge/TypeScript-5-blue.svg)](https://www.typescriptlang.org)
[![Node.js 22](https://img.shields.io/badge/Node.js-22-339933.svg)](https://nodejs.org)
[![pnpm 11](https://img.shields.io/badge/pnpm-11-f69220.svg)](https://pnpm.io)
[![MongoDB](https://img.shields.io/badge/MongoDB-47A248.svg)](https://www.mongodb.com)

</div>

> **One link per guest, only their own photos — a request is authorised and
> signs a URL, so image bytes never pass through the JSON control plane, in
> either direction.**

---

## 🧭 Table of contents

- [What this repository is](#-what-this-repository-is)
- [How it works](#-how-it-works)
- [Features](#-features)
- [Tech stack](#-tech-stack)
- [Repository layout](#-repository-layout)
- [Getting started](#-getting-started)
- [Configuration and environment variables](#-configuration-and-environment-variables)
- [Scripts](#-scripts)
- [Testing](#-testing)
- [CI/CD and workflows](#-cicd-and-workflows)
- [Troubleshooting](#-troubleshooting)
- [Deployment](#-deployment)
- [API at a glance](#-api-at-a-glance)
- [Working as an agent](#-working-as-an-agent)
- [Documentation](#-documentation)
- [Contributing](#-contributing)
- [Security](#-security)
- [License](#-license)

## 📦 What this repository is

This repository is the **backend** of OpenPic: a Next.js (App Router) API that
serves the organiser dashboard, the attendee page and the admin console. It
contains HTTP route handlers, the server-side domain layer, the shared Zod
contracts, and the full test suite.

No product UI ships here: the product surface is the JSON API described in the
[API contract](docs/API%20Contract.md), which clients (web / mobile) call.
`apps/web/src/app` holds the API route handlers in `api/` plus the root
`layout.tsx` and a placeholder landing page (`page.tsx`).

## 🏗 How it works

Three planes keep image bytes out of the JSON API, in both directions.

```mermaid
flowchart LR
    C["Client"] -->|JSON| CTRL["Control plane<br/>/api/v1"]
    C -->|presigned PUT| STORE[("Object storage<br/>originals")]
    CTRL -->|signed URL, never bytes| C
    C -->|GET signed URL| MEDIA["Media plane<br/>cached derivatives"]
    MEDIA --> STORE
```

| Plane   | Carries         | Authorisation                                                      |
| ------- | --------------- | ------------------------------------------------------------------ |
| Control | JSON            | Better Auth session, bearer token, attendee session, internal HMAC |
| Media   | image bytes out | path-bound HMAC signature with an expiry                           |
| Storage | image bytes in  | presigned S3 PUT                                                   |

A request therefore never proxies an image: the handler authorises, then signs a
URL. The full component map, sequence diagrams and state machines are in
[`docs/Diagrams.md`](docs/Diagrams.md).

## ✨ Features

- **Identity** — email/phone OTP sign-in, optional second factor, session and
  device management, account deletion.
- **Tenancy and collaboration** — tenants with members and roles, invitations,
  event-scoped collaborators, tenant isolation enforced in every query.
- **Billing** — plans catalogue, entitlements and usage counters, subscribe /
  upgrade / downgrade / cancel, add-ons, invoices, transactions, dunning and
  scheduled plan changes. Cashfree is implemented behind the payment port;
  `PAYMENT_PROVIDER` admits only `memory` and `cashfree`, so a value that names
  no adapter (`stripe`) is refused by the boot validator.
- **Events** — CRUD, archive, upload windows, public access links and QR codes,
  branding assets.
- **Uploads and media** — multipart presigned uploads and upload sessions, batch
  resolution, derivative status and reprocessing, signed media URLs.
- **Attendee experience** — public event lookup, consent, liveness check,
  selfie upload, face-match, personal gallery, originals and downloads.
- **Notifications** — routing matrix, fan-out, digests, quiet hours, delivery
  retries, in-app feed, unread count, preferences, one-click unsubscribe.
- **Mobile push** — per-device push-token registration (`/me/push-tokens`) and a
  WhatsApp reachability probe (`/me/whatsapp-capability:probe`), each behind its
  own phase switch; only a token's digest is stored.
- **Compliance and operations** — data-subject requests, consent history,
  retention sweeps, audit logs, health/readiness probes, HMAC-guarded cron
  endpoints, rate limiting, idempotency, ETag and cursor pagination.

## 🧰 Tech stack

| Area      | Choice                                                                    |
| --------- | ------------------------------------------------------------------------- |
| Runtime   | Node.js ≥ 22.12, pnpm 11 workspace                                        |
| Framework | Next.js 15 App Router — API route handlers, root layout, placeholder page |
| Language  | TypeScript 5, `strict`, no `any`                                          |
| Data      | MongoDB (driver + Atlas), replica set required for transactions           |
| Contracts | Zod schemas in `packages/contracts`, shared by handlers and clients       |
| Auth      | Better Auth (session cookie, OTP, second factor)                          |
| Storage   | S3-compatible object storage (Cloudflare R2) through presigned URLs       |
| Messaging | Novu workflows behind a transport port                                    |
| Payments  | Cashfree behind a payment port; Stripe reserved and fails closed          |
| Logging   | `pino` behind a `Logger` port (stdout or Better Stack)                    |
| Tests     | Vitest (unit + integration), Playwright (API journeys), MSW, in-memory DB |

## 🗃 Repository layout

| Path                   | Contents                                                            |
| ---------------------- | ------------------------------------------------------------------- |
| `apps/web/src/app/api` | Route handlers — the HTTP surface                                   |
| `apps/web/src/server`  | Domain, services, repositories, adapters, jobs, security, tenancy   |
| `apps/web/src/test`    | Unit and integration specs, factories, MSW mocks                    |
| `apps/web/e2e`         | Playwright journeys across several routes                           |
| `packages/contracts`   | Zod request/response schemas and derived types                      |
| `docs`                 | API contract, architecture, conventions, ADRs, design notes         |
| `scripts`              | One-off admin processes: indexes, Novu sync, git hooks              |
| `eslint-rules`         | Local rules (no direct collection access, no direct vendor imports) |

## 🚀 Getting started

### Prerequisites

- Node.js ≥ 22.12 — `.nvmrc` pins the version (`nvm use`).
- pnpm 11 through Corepack: `corepack enable`.
- Docker, for the local MongoDB. Any MongoDB 7 replica set works instead.

> [!IMPORTANT]
> Transactions are used on several paths, so a standalone `mongod` is not
> enough: the database must be a **replica set**. The recipes below start a
> single-node one.

### 1. Install

```bash
pnpm install --frozen-lockfile
```

### 2. Start MongoDB

```bash
docker run -d --name openpic-mongo -p 27017:27017 \
  mongo:7 --replSet rs0 --bind_ip_all
docker exec openpic-mongo mongosh --quiet \
  --eval 'rs.initiate({_id:"rs0",members:[{_id:0,host:"127.0.0.1:27017"}]})'
```

The member advertises `127.0.0.1:27017`, so the default `MONGODB_URI` in
`.env.example` reaches the set from the host. A plain `rs.initiate()` advertises
the container's own hostname instead, which the driver cannot resolve. Confirm
the member is primary:

```bash
docker exec openpic-mongo mongosh --quiet --eval 'db.hello().isWritablePrimary'   # true
```

### 3. Configure

```bash
cp .env.example .env
```

Every value in the copy works locally: providers default to in-memory doubles
and the secrets are development placeholders. Change a value only for a provider
you want to exercise for real.

### 4. Create the indexes

Once per database. The scripts read `process.env` only, so export the file first:

```bash
set -a; . ./.env; set +a
pnpm db:ensure-indexes
```

### 5. Run

```bash
pnpm dev
curl -s localhost:3000/api/v1/health   # {"status":"ok"}
```

### Run the checks

```bash
pnpm typecheck && pnpm lint && pnpm format:check
pnpm test:unit                  # no external service needed
pnpm test:int                   # downloads the in-memory MongoDB on the first run
pnpm build && pnpm test:e2e     # e2e drives the built server
```

## ⚙ Configuration and environment variables

Every setting comes from the environment: there are no config files in this
repository, and no hard-coded tunables. `.env.example` is the copy-paste
template — one line per variable, each value chosen to work locally — and
[`docs/Configuration.md`](docs/Configuration.md) carries the same reference with
the longer per-provider notes.

```bash
cp .env.example .env      # .env is git-ignored — never commit a real secret
```

- `pnpm dev`, `pnpm build` and `pnpm start` load `.env` themselves.
- The one-off scripts (`pnpm db:ensure-indexes`, `pnpm novu:upsert-workflows`,
  `pnpm novu:assert-no-drift`) read the process environment only. Export the file
  in the same shell first: `set -a; . ./.env; set +a`.
- Quote a value that contains `&`, `#` or a space, or the shell truncates it when
  the file is sourced — an Atlas connection string with query parameters is the
  usual case.
- The test suites need no `.env`: the integration suite starts its own in-memory
  MongoDB replica set and builds its own environment, and the e2e launchers do
  the same.
- Validation runs once, on the first call into
  `apps/web/src/server/config/env.ts`. A bad value refuses to start and names the
  offending variable — never its value. To check an environment before deploying,
  run `node scripts/check-env.ts` from the repository root: it exits non-zero and
  prints the offending names only.
- Runtime tunables — rate-limit numbers, upload windows, retention windows — are
  **not** environment variables: they live in the `platformSettings` document.
- Never commit a real secret. The repository runs a secret scan on every pull
  request.

### What refuses to boot

- Required to boot, in every environment: `APP_ENV`, `APP_BASE_URL`,
  `ALLOWED_ORIGINS`, `MONGODB_URI`, and the five signing secrets —
  `BETTER_AUTH_SECRET`, `INTERNAL_API_SECRET`, `CRON_SECRET`,
  `UNSUBSCRIBE_SIGNING_SECRET` and `MEDIA_SIGNING_SECRET_CURRENT`.
- `staging` and `production` refuse a signing secret shorter than 32 characters,
  and they refuse a set-but-short `MEDIA_SIGNING_SECRET_PREVIOUS`.
- `production` also requires `TRUSTED_CLIENT_IP_HEADER`, and refuses `memory` for
  every one of the five provider selectors.
- A selector value that names no adapter is refused at boot, so an operator
  cannot select a backend the code does not build.

### Which environment is which

| `APP_ENV`     | What it changes                                                                                         |
| ------------- | ------------------------------------------------------------------------------------------------------- |
| `development` | Lenient: every provider defaults to `memory`, and every example value works.                            |
| `test`        | Unit and integration suites; unlocks the test-only read-back surfaces.                                  |
| `e2e`         | Playwright's server; unlocks the same test-only surfaces and the log capture.                           |
| `staging`     | Strict secrets (32+ characters). `memory` providers are still accepted.                                 |
| `production`  | Strict secrets, a named `TRUSTED_CLIENT_IP_HEADER`, and a real backend for all five provider selectors. |

### Provider selection

Each provider defaults to `memory`, an in-process double that lets the app boot
and every route answer with no vendor account. Selecting a real backend makes its
credentials mandatory: a blank credential refuses the request instead of silently
degrading to the double.

| Selector              | Values               | Credentials the selection then requires                                                                                                                                              |
| --------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `RATE_LIMIT_PROVIDER` | `memory`, `redis`    | `RATE_LIMIT_UPSTASH_REST_URL`, `RATE_LIMIT_UPSTASH_REST_TOKEN`                                                                                                                       |
| `STORAGE_PROVIDER`    | `memory`, `s3`       | `STORAGE_ENDPOINT`, `STORAGE_REGION`, `STORAGE_ACCESS_KEY_ID`, `STORAGE_SECRET_ACCESS_KEY`, `R2_BUCKET_ORIGINALS`, `R2_BUCKET_THUMBNAILS`, `R2_BUCKET_EXPORTS`, `R2_BUCKET_BRANDING` |
| `QUEUE_PROVIDER`      | `memory`, `upstash`  | `QUEUE_UPSTASH_REST_URL`, `QUEUE_UPSTASH_REST_TOKEN`                                                                                                                                 |
| `PAYMENT_PROVIDER`    | `memory`, `cashfree` | `CASHFREE_CLIENT_ID`, `CASHFREE_CLIENT_SECRET`, `CASHFREE_API_VERSION`, `CASHFREE_WEBHOOK_SECRET`                                                                                    |
| `MESSAGE_TRANSPORT`   | `memory`, `novu`     | `NOVU_API_KEY`                                                                                                                                                                       |

### Phase flags

Two phased surfaces are gated per request by a flag read outside the validated
schema, so a deployment turns one on — or rolls it back — without a restart. A
flag is on only when its value is exactly `true`; every other value, including a
typo, answers `404`.

| Variable           | Default | Surface it enables                                                                         |
| ------------------ | ------- | ------------------------------------------------------------------------------------------ |
| `FEATURE_WHATSAPP` | off     | `POST /api/v1/me/whatsapp-capability:probe` (phase 2).                                     |
| `FEATURE_PUSH`     | off     | GET/POST `/api/v1/me/push-tokens` and DELETE `/api/v1/me/push-tokens/{tokenId}` (phase 3). |

<details>
<summary><strong>Full environment variable reference (all 52 variables)</strong></summary>

#### Core

| Variable                   | Local value in `.env.example` | Required     | What it does                                                                                                                                                                                             |
| -------------------------- | ----------------------------- | ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `APP_ENV`                  | `development`                 | Always       | Deploy environment; selects the strictness above.                                                                                                                                                        |
| `APP_BASE_URL`             | `http://localhost:3000`       | Always       | Absolute http(s) URL the server builds its own links from. No trailing slash.                                                                                                                            |
| `PORT`                     | `3000`                        | Optional     | HTTP port the app listens on.                                                                                                                                                                            |
| `ALLOWED_ORIGINS`          | `http://localhost:3000`       | Always       | Comma-separated absolute origins allowed to call the API. At least one.                                                                                                                                  |
| `TRUSTED_CLIENT_IP_HEADER` | —                             | `production` | Header your edge overwrites with the client IP (`x-real-ip` on Vercel, `cf-connecting-ip` behind Cloudflare). Unset outside production keeps the fallback: `x-forwarded-for` leftmost, then `x-real-ip`. |

#### Database

| Variable                              | Local value in `.env.example`       | Required | What it does                                                                                                  |
| ------------------------------------- | ----------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------- |
| `MONGODB_URI`                         | `mongodb://localhost:27017/openpic` | Always   | `mongodb://` or `mongodb+srv://`. Must point at a replica set: several paths use multi-document transactions. |
| `MONGODB_MAX_POOL_SIZE`               | `10`                                | Optional | Size of the shared connection pool.                                                                           |
| `MONGODB_SERVER_SELECTION_TIMEOUT_MS` | `5000`                              | Optional | How long the driver waits for a usable server.                                                                |
| `MONGODB_CONNECT_TIMEOUT_MS`          | `10000`                             | Optional | Connection-establishment timeout.                                                                             |
| `MONGODB_SOCKET_TIMEOUT_MS`           | `45000`                             | Optional | Socket inactivity timeout.                                                                                    |
| `ATLAS_SEARCH_ENABLED`                | `false`                             | Optional | `true` makes `pnpm db:ensure-indexes` create the Atlas vector-search index. Only meaningful on Atlas.         |

#### Authentication and signing

| Variable                        | Local value in `.env.example`                  | Required | What it does                                                               |
| ------------------------------- | ---------------------------------------------- | -------- | -------------------------------------------------------------------------- |
| `BETTER_AUTH_SECRET`            | `dev-better-auth-secret-0123456789abcdef`      | Always   | Session and auth signing. Development value only.                          |
| `SESSION_TTL_SECONDS`           | `604800`                                       | Optional | Session lifetime; defaults to 7 days.                                      |
| `INTERNAL_API_SECRET`           | `dev-internal-api-secret-0123456789abcdef`     | Always   | Signs the internal server-to-server surface.                               |
| `CRON_SECRET`                   | `dev-cron-secret-0123456789abcdefghijklmnop`   | Always   | Bearer the scheduled endpoints accept; Vercel Cron presents this value.    |
| `UNSUBSCRIBE_SIGNING_SECRET`    | `dev-unsubscribe-signing-secret-0123456789ab`  | Always   | Signs one-click unsubscribe links.                                         |
| `MEDIA_SIGNING_SECRET_CURRENT`  | `dev-media-signing-secret-0123456789abcdef`    | Always   | Signs media URLs.                                                          |
| `MEDIA_SIGNING_SECRET_PREVIOUS` | `dev-media-signing-secret-previous-0123456789` | Optional | The retired key during a rotation, so links issued before it still verify. |

#### Logging

| Variable                   | Local value in `.env.example`     | Required                                     | What it does                                        |
| -------------------------- | --------------------------------- | -------------------------------------------- | --------------------------------------------------- |
| `LOG_LEVEL`                | `info`                            | Optional                                     | `fatal`, `error`, `warn`, `info`, `debug`, `trace`. |
| `LOG_TRANSPORTS`           | `stdout`                          | Optional                                     | Comma-separated: `stdout`, `betterstack`.           |
| `LOG_PRETTY`               | `false`                           | Optional                                     | Pretty-print for a terminal; development only.      |
| `BETTERSTACK_SOURCE_TOKEN` | —                                 | When `LOG_TRANSPORTS` includes `betterstack` | Source token for the log aggregator.                |
| `LOG_INGEST_HOST`          | `https://in.logs.betterstack.com` | Optional                                     | Aggregator ingest endpoint.                         |

#### Rate limiting

| Variable                        | Local value in `.env.example` | Required     | What it does                                                                    |
| ------------------------------- | ----------------------------- | ------------ | ------------------------------------------------------------------------------- |
| `RATE_LIMIT_PROVIDER`           | `memory`                      | Optional     | `memory` or `redis`.                                                            |
| `RATE_LIMIT_UPSTASH_REST_URL`   | —                             | With `redis` | Upstash REST URL.                                                               |
| `RATE_LIMIT_UPSTASH_REST_TOKEN` | —                             | With `redis` | Upstash REST token.                                                             |
| `RATE_LIMIT_SALT`               | `openpic-dev-rate-limit-salt` | Optional     | Salt mixed into hashed rate-limit identities. Set a strong value in production. |

#### Object storage

| Variable                    | Local value | Required  | What it does                                          |
| --------------------------- | ----------- | --------- | ----------------------------------------------------- |
| `STORAGE_PROVIDER`          | `memory`    | Optional  | `memory` or `s3`.                                     |
| `STORAGE_ENDPOINT`          | —           | With `s3` | S3-compatible endpoint (Cloudflare R2 or any S3 API). |
| `STORAGE_REGION`            | —           | With `s3` | Bucket region; `auto` on R2.                          |
| `STORAGE_ACCESS_KEY_ID`     | —           | With `s3` | Access key id.                                        |
| `STORAGE_SECRET_ACCESS_KEY` | —           | With `s3` | Secret access key.                                    |
| `R2_BUCKET_ORIGINALS`       | —           | With `s3` | Bucket for uploaded originals.                        |
| `R2_BUCKET_THUMBNAILS`      | —           | With `s3` | Bucket for derivatives.                               |
| `R2_BUCKET_EXPORTS`         | —           | With `s3` | Bucket for generated exports.                         |
| `R2_BUCKET_BRANDING`        | —           | With `s3` | Bucket for branding assets.                           |

#### Work queue

| Variable                   | Local value | Required       | What it does                           |
| -------------------------- | ----------- | -------------- | -------------------------------------- |
| `QUEUE_PROVIDER`           | `memory`    | Optional       | `memory` or `upstash`.                 |
| `QUEUE_UPSTASH_REST_URL`   | —           | With `upstash` | Upstash REST URL for the work queue.   |
| `QUEUE_UPSTASH_REST_TOKEN` | —           | With `upstash` | Upstash REST token for the work queue. |

#### Payments

| Variable                  | Local value | Required         | What it does                                                                             |
| ------------------------- | ----------- | ---------------- | ---------------------------------------------------------------------------------------- |
| `PAYMENT_PROVIDER`        | `memory`    | Optional         | `memory` or `cashfree`.                                                                  |
| `CASHFREE_CLIENT_ID`      | —           | With `cashfree`  | Payment adapter client id.                                                               |
| `CASHFREE_CLIENT_SECRET`  | —           | With `cashfree`  | Payment adapter client secret.                                                           |
| `CASHFREE_API_VERSION`    | —           | With `cashfree`  | API version sent as the pinned `x-api-version` header.                                   |
| `CASHFREE_WEBHOOK_SECRET` | —           | With `cashfree`  | Verifies webhook signatures.                                                             |
| `CASHFREE_LIVE_PLAN_ID`   | —           | Never at runtime | Only the opt-in live sandbox contract test reads it (the env flag CASHFREE_LIVE_TEST=1). |

#### Messaging

| Variable                       | Local value in `.env.example` | Required                          | What it does                                                                                                    |
| ------------------------------ | ----------------------------- | --------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `MESSAGE_TRANSPORT`            | `memory`                      | Optional                          | `memory` or `novu`.                                                                                             |
| `MESSAGE_TRANSPORT_TIMEOUT_MS` | `10000`                       | Optional                          | Request timeout for the transport.                                                                              |
| `NOVU_BASE_URL`                | `https://api.novu.co`         | Optional                          | Transport API origin.                                                                                           |
| `NOVU_API_KEY`                 | —                             | With `novu`                       | Transport adapter, and the two Novu admin scripts below.                                                        |
| `NOVU_WEBHOOK_SECRET`          | —                             | Whenever delivery receipts are on | Signing secret for `POST /api/v1/webhooks/novu`. Blank refuses every receipt, so an unset value is fail-closed. |

</details>

Two derivations worth knowing, because they explain why some keys are named after
a vendor and some are not: a selector value names the adapter it builds (`upstash`
builds the Upstash REST queue, `s3` an S3-protocol client), while only a physical
resource keeps its vendor's name — a bucket is the deployment's own, so the four
bucket variables carry the R2_ prefix. The rule, and the four names retired in
its favour, are recorded in
[ADR-0998](docs/adr/ADR-0998-provider-naming-and-selector-vocabulary.md); the
retired names have **no alias**, so a process that still sets one is refused
exactly as if it had set nothing.

## 📜 Scripts

| Command                      | What it does                                                  |
| ---------------------------- | ------------------------------------------------------------- |
| `pnpm dev`                   | Start the API in development mode                             |
| `pnpm build`                 | Production build (`output: "standalone"`)                     |
| `pnpm start`                 | Serve the production build; `pnpm build` must run first       |
| `pnpm test`                  | Unit suite, then integration suite                            |
| `pnpm test:unit`             | Vitest `unit` project — pure logic, validators, guards        |
| `pnpm test:int`              | Vitest `integration` project — routes, DB, adapters           |
| `pnpm test:e2e`              | Playwright journeys against a built server                    |
| `pnpm test:coverage`         | Both Vitest projects with coverage thresholds                 |
| `pnpm typecheck`             | `tsc --noEmit` across the workspace and both packages         |
| `pnpm lint`                  | ESLint (flat config, includes the local rules)                |
| `pnpm format`                | Prettier write; `format:check` for the CI form                |
| `pnpm check:git-identity`    | Refuse a commit whose git `user.name`/`user.email` is corrupt |
| `pnpm audit`                 | Dependency audit at `moderate` and above                      |
| `pnpm db:ensure-indexes`     | Create collections, indexes and TTL indexes                   |
| `pnpm novu:upsert-workflows` | Push the notification workflow set to Novu                    |
| `pnpm novu:assert-no-drift`  | Fail when Novu's workflows differ from the repository's copy  |
| `pnpm prepare`               | Installed by `pnpm install`: sets up the git hooks            |

Run one spec while you work — the filter is a path, and the project's own
configuration applies:

```bash
pnpm exec vitest run --project unit apps/web/src/test/unit/readme-run-guide.test.ts
```

## 🧪 Testing

The suite is the specification, and it is layered:

- **Unit** (`pnpm test:unit`) — pure functions, validators, mappers, guards and
  the repository's own documentation/ADR guards.
- **Integration** (`pnpm test:int`) — route handlers and services against
  `mongodb-memory-server` started as a **replica set** (transactions behave as in
  production) with every outbound HTTP call served by MSW configured with
  `onUnhandledRequest: "error"` — an unhandled request is a failure, not a warning.
- **E2E** (`pnpm test:e2e`) — Playwright, reserved for journeys that span several
  routes.

Fixtures are built only through `buildX(overrides)` factories that parse their own
output, so a fixture cannot drift from its schema. Coverage gates are 80% for the
whole of the included code and 90% for `server/domain` and `server/services`.

## 🔄 CI/CD and workflows

Nine workflows live in [`.github/workflows`](.github/workflows). Two gate a pull
request; four more guard, publish or alert; the last three post Discord status
(`pr_closure_notifier.yml`, `pr_related_notification_scheduler.yml`,
`production_deployment_failed_notification_scheduler.yml`) and cannot gate a
merge:

| Workflow                           | File                                | What it does                                                                                                  |
| ---------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `CI`                               | `ci.yml`                            | Typecheck, lint, unit, integration, coverage, build, e2e, shipped-tree audit (`--prod`), gitleaks secret scan |
| `PR Checks`                        | `pr_checks.yml`                     | Branch name, PR title, lint and format check, coverage, env-var docs, unit suite                              |
| `CI Evidence Guard`                | `ci_evidence_guard.yml`             | Fails a pushed head whose PR conflicts with `main`, or that has no `CI` / `PR Checks` run                     |
| `Create Draft PR on New Branch`    | `new_branch_flow.yml`               | Opens a draft PR when a branch is created                                                                     |
| `Version Bump`                     | `version_bump.yml`                  | semantic-release on `main`: version, changelog, tag                                                           |
| `Vercel Production Deploy Monitor` | `production_deployment_monitor.yml` | Alerts when a production deployment fails                                                                     |

The `audit` job is blocking and audits the shipped tree only; the dev/test
toolchain is reported by the non-blocking `audit-dev` job, so an advisory with no
upstream fix cannot redden a lane for code that is never deployed. A superseded
pull-request run is cancelled by the `concurrency` block, so a push during a run
measures only the newest head.

> [!IMPORTANT]
> `CI` and `PR Checks` trigger on `pull_request`, and GitHub creates **no**
> `pull_request` run while a PR has a merge conflict — the head would then show
> a green rollup although the suite never ran. `CI Evidence Guard` closes that
> hole: it triggers on `push`, which is not conflict-suppressed, and fails the
> head instead of trusting the rollup.

## 🩺 Troubleshooting

| Symptom                                                                                   | Cause                                                                               | Fix                                                                                             |
| ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `Transaction numbers are only allowed on a replica set member or mongos`                  | `MONGODB_URI` points at a standalone `mongod`; several paths use transactions.      | Start a single-node replica set (the recipe above) and re-check `db.hello().isWritablePrimary`. |
| `MongoServerSelectionError` right after starting the container                            | The replica set was never initiated, or it advertises the container's own hostname. | Re-run `rs.initiate` with `127.0.0.1:27017` as shown above, then restart the app.               |
| The process exits with `Invalid application configuration: VAR_NAME`                      | A required variable is missing or malformed. The message names keys, never values.  | Diff `.env` against `.env.example`, then repeat the check with `node scripts/check-env.ts`.     |
| `Invalid application configuration: PAYMENT_PROVIDER` after setting a value like `stripe` | The selector's value names no adapter the code builds.                              | Use an admitted value — see [Provider selection](#provider-selection).                          |
| `Error: listen EADDRINUSE: address already in use :::3000`                                | Another process holds the port.                                                     | Start on another port: `PORT=3001 pnpm dev`. The e2e launcher honours `E2E_PORT`.               |
| `pnpm db:ensure-indexes` refuses the configuration although `.env` looks right            | The script reads the process environment only; `.env` was never exported.           | `set -a; . ./.env; set +a` in the same shell, then re-run the script.                           |
| The first `pnpm test:int` is slow and later runs are not                                  | `mongodb-memory-server` downloads a MongoDB binary once.                            | Nothing to fix; the download is cached under `~/.cache/mongodb-binaries`.                       |
| A commit is refused by the identity check                                                 | The commit's `user.name`/`user.email` is unusable.                                  | Set them in the repository scope with `git config user.name` and `git config user.email`.       |

## ☁ Deployment

Production runs on Vercel: the deployment is the same workspace build, and
`production_deployment_monitor.yml` alerts when a production deployment fails.

1. **Environment.** Set the always-required variables, then the production-only
   ones: `TRUSTED_CLIENT_IP_HEADER`, a real backend and its credentials for all
   five provider selectors, and your own `RATE_LIMIT_SALT`.
   `APP_ENV=production` is what switches the strict rules on, and it is a runtime
   variable — the same build serves every environment.
2. **Indexes.** Run `pnpm db:ensure-indexes` once against the production database
   as an admin process. It is never a route handler and never runs at boot.
3. **Scheduled work.** `apps/web/vercel.json` declares the cron schedule; every
   entry calls the internal surface, which accepts the `CRON_SECRET` bearer, and
   Vercel presents that value when the project has `CRON_SECRET` set.
4. **Smoke test.** `curl -s https://<host>/api/v1/health` must answer
   `{"status":"ok"}`. The same endpoint is the readiness probe the e2e launcher
   waits on.
5. **Rollback.** Redeploy the previous build. No process keeps state a restart
   would lose — configuration is the environment and durable state is MongoDB
   (twelve-factor, `docs/CONVENTIONS.md` §6).

> [!CAUTION]
> `production` refuses to boot with a `memory` provider, an unset
> `TRUSTED_CLIENT_IP_HEADER`, or a signing secret shorter than 32 characters. A
> misconfigured production deployment fails closed at startup instead of serving
> from in-process doubles.

## 🔌 API at a glance

- **Base path** `/api/v1`; the auth surface is `/api/auth/*` (library-owned).
- **Tenancy in the path** — `/api/v1/tenants/{tenantId}/…`, where `current` is
  accepted as an alias for the caller's active tenant.
- **Attendee surface** `/api/v1/p/*` — public, keyed by the event's slug and an
  anonymous attendee session, so no account is needed to see your own photos.
- **Internal surface** `/api/v1/internal/*` — server-to-server only, guarded by an
  HMAC signature and fetch-metadata checks; browser contexts are refused.
- **Envelopes, errors, pagination, idempotency, ETags, rate limits** are normative
  in the [API contract](docs/API%20Contract.md) — read Part 0 before adding a
  route.

## 🤖 Working as an agent

This repository is built to be worked by autonomous agents as well as by people:
the rules are files, the gates are commands, and every command below runs
headless with nothing to answer. [AGENTS.md](AGENTS.md) is the operating
contract and [docs/CONVENTIONS.md](docs/CONVENTIONS.md) is the authoritative
engineering standard.

- Work in a worktree off `main`, one branch per task, named
  `OP-<number>-(feature|bug|task)-<slug>`. Never commit to `main`.
- Tests come first: a failing test that fails for the right reason, then the
  smallest change that makes it pass. Never edit, skip or weaken a test to green
  a suite.
- Record any expensive-to-reverse decision as an ADR under `docs/adr/`, and carry
  its ledger row into the same pull request.
- Validate the environment before it becomes a mystery: `node scripts/check-env.ts`
  prints offending variable names and exits non-zero, so a failure is a diff, not
  a stack trace.
- Never write a secret into a file, a log line, a test fixture or a command line.

The definition of green, in this order:

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm format:check
pnpm test:unit
pnpm test:int
pnpm build
pnpm test:e2e
```

Facts that save a first run:

- No `.env` is needed for any gate above: both Vitest projects and the e2e
  launchers build their own environment. `.env` is needed only for `pnpm dev` and
  the admin scripts.
- `pnpm test:int` needs no MongoDB container — it starts an in-memory replica set
  and downloads that binary on the first run.
- The suite is hermetic: outbound HTTP is served by MSW with an error on every
  unhandled request, so no gate depends on a vendor being reachable.
- `pnpm test:int` is the slow project. While iterating, run one file with
  `pnpm exec vitest run --project integration <path>`.

## 📚 Documentation

| Document                                                                           | Read it for                                                         |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| [API Contract](docs/API%20Contract.md)                                             | Endpoints, envelopes, error codes, entitlements, cron, workers      |
| [Architecture diagrams](docs/Diagrams.md)                                          | Planes, components, sequences, state machines                       |
| [Notification and Database Design](docs/Notification%20and%20Database%20Design.md) | Collections, indexes, notification routing matrix                   |
| [Subscription flow](docs/Subscription%20flow.md)                                   | Billing lifecycle from checkout to dunning                          |
| [Upload flow](docs/Upload%20flow.md)                                               | Presigned multipart upload to derivative publication                |
| [Configuration](docs/Configuration.md)                                             | Every environment variable: default, when required, provider wiring |
| [Engineering conventions](docs/CONVENTIONS.md)                                     | The authoritative standard: TDD, contracts, logging, DoD            |
| [Architecture Decision Records](docs/adr/README.md)                                | Why each expensive-to-reverse decision was made                     |
| [Contributing](CONTRIBUTING.md)                                                    | Workflow, review gates, contribution terms                          |
| [Agent operating rules](AGENTS.md)                                                 | How autonomous agents pick up, land and review work                 |

## 🤝 Contributing

Contributions come from contributors the owner has added to the repository.
Before you start, read [CONTRIBUTING.md](CONTRIBUTING.md): it covers the branch
and commit format, the test-first workflow, the coding conventions, the ADR
process, the pull-request gates, and the contribution terms that let the owner
relicense the project later.

Agents work to the same rules; [AGENTS.md](AGENTS.md) is their entry point.

## 🔒 Security

Please do not open a public issue for a vulnerability. Report it privately through
[GitHub security advisories](https://github.com/yahodu/openpic-webapp/security/advisories/new)
with the affected route, a reproduction and the impact you believe it has. The
maintainers triage reports privately.

## 📄 License

**Proprietary — all rights reserved.** You may read the code and evaluate it, but
you may not use, run, host, modify or distribute it, for free or for money,
without the owner's written permission. Contributions are welcome from approved
contributors and are licensed to the owner so the license can change in the
future. The full terms are in [LICENSE](LICENSE).

Third-party packages keep their own licenses; the audit confirming that those
terms do not prevent this license is recorded in
[ADR-0991](docs/adr/ADR-0991-proprietary-license.md).
