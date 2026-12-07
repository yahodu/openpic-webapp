import { z } from "zod";

/**
 * The route registry and its conformance checker (OP-142 §1, ADR-1005 D1).
 *
 * Every route under `app/api/v1` declares, in one place, who may call it (an
 * auth label), how it is rate limited (a contract §0.11 class), whether it
 * needs an `Idempotency-Key`, which contract section it implements and its
 * request/response schemas. The tree and the registry are compared by
 * `checkRouteRegistry`, and two specs run that comparison: one over fixtures
 * (`route-registry-completeness.test.ts`) and one over the real tree
 * (`route-registry-conformance.test.ts`), so a route that ships unregistered,
 * or a registry entry whose file is gone, fails CI instead of production.
 *
 * Two conventions matter:
 *
 *   - Only a file named exactly `route.ts` is a route module. The tree also
 *     holds `internal/cron/_lib/*-route.ts` helpers that have no pipeline
 *     surface; {@link routeTemplateFromFile} answers `""` for them, so they can
 *     neither become an `unregistered_route` violation nor be registered.
 *   - A success body is typed where it is produced (`defineRoute`'s `response`
 *     schema). The registry records the *surface* — that a response schema and,
 *     where the module reads one, a request body exist — and the OpenAPI
 *     document it feeds publishes the shared error surface (§0.6/§0.12, D2).
 *     Per-route JSON schemas are a follow-up, not a gate the tests pin.
 */

/** The auth labels a registration may declare (D1). */
export const AUTH_LABELS = [
  "optional",
  "user",
  "admin",
  "internal",
  "webhook",
  "attendee",
  "test_only",
] as const;

/** A member of {@link AUTH_LABELS}. */
export type AuthLabel = (typeof AUTH_LABELS)[number];

/** The idempotency dispositions a registration may declare (contract §0.9). */
export const IDEMPOTENCY_MODES = ["required", "optional", "none"] as const;

/** A member of {@link IDEMPOTENCY_MODES}. */
export type IdempotencyMode = (typeof IDEMPOTENCY_MODES)[number];

/**
 * The contract §0.11 rate classes, plus `none` for a route the contract does
 * not schedule (the `test_only` surface).
 */
export const RATE_CLASSES = [
  "auth.otp",
  "auth.verify",
  "read.hot",
  "read.normal",
  "write.normal",
  "upload.resolve",
  "upload.sign",
  "upload.complete",
  "attendee.session",
  "selfie.submit",
  "liveness.challenge",
  "public.gallery",
  "media.sign",
  "admin",
  "webhook",
  "internal",
  "none",
] as const;

/** A member of {@link RATE_CLASSES}. */
export type RateClass = (typeof RATE_CLASSES)[number];

/** The HTTP methods a Next.js route module may export as a handler. */
export const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] as const;

/** A member of {@link HTTP_METHODS}. */
export type HttpMethod = (typeof HTTP_METHODS)[number];

/** One route's declaration. */
export interface RouteRegistration {
  /** The pipeline template, `:param` style (`/api/v1/me/push-tokens/:tokenId`). */
  readonly route: string;
  /** The handlers the route module exports. */
  readonly methods: readonly HttpMethod[];
  /** Who may call it. */
  readonly auth: AuthLabel;
  /** The contract §0.11 class the route is limited under. */
  readonly rateClass: RateClass;
  /** Whether the route needs, honours or ignores `Idempotency-Key`. */
  readonly idempotency: IdempotencyMode;
  /** The contract section it implements (`"§1.2"`); `null` only on `test_only`. */
  readonly section: string | null;
  /** The request body schema, present only when the module reads a body. */
  readonly body?: z.ZodType | undefined;
  /** The response schema the module projects through. */
  readonly response: z.ZodType;
}

/** One route module found on disk, with the handlers it exports. */
export interface RouteSourceFile {
  /** The repository-relative path to the `route.ts`. */
  readonly file: string;
  /** The HTTP handlers the module exports. */
  readonly methods: readonly HttpMethod[];
}

/** One way the registry and the tree disagree. */
export type RegistryViolationCode =
  | "unregistered_route"
  | "orphan_registration"
  | "missing_field"
  | "invalid_field_value"
  | "method_mismatch"
  | "malformed_section"
  | "unexpected_request_schema"
  | "duplicate_registration";

/** One drift found by {@link checkRouteRegistry}. */
export interface RegistryViolation {
  /** The rule that failed. */
  readonly code: RegistryViolationCode;
  /** The offending template, or the file when it has none. */
  readonly route: string;
  /** Human-readable detail that names the route and the offending value. */
  readonly detail: string;
}

/** The input {@link checkRouteRegistry} judges. */
export interface RouteRegistryInput {
  /** The route modules found on disk. */
  readonly routes: readonly RouteSourceFile[];
  /** The registrations the registry declares. */
  readonly registrations: readonly RouteRegistration[];
}

/**
 * The placeholder schemas the real registry uses.
 *
 * The registry's job is to prove every route *has* a request/response schema,
 * not to restate the route's own Zod types (see the module docblock).
 */
const UNMODELED_SCHEMA: z.ZodType = z.unknown();

/**
 * Build one registry entry.
 *
 * @param route - The pipeline template.
 * @param methods - The exported handlers.
 * @param auth - The auth label.
 * @param rateClass - The contract §0.11 class.
 * @param idempotency - The `Idempotency-Key` disposition.
 * @param section - The contract section, or `null` on a `test_only` route.
 * @param readsBody - Whether the module reads a request body.
 * @returns The registration.
 */
function entry(
  route: string,
  methods: readonly HttpMethod[],
  auth: AuthLabel,
  rateClass: RateClass,
  idempotency: IdempotencyMode,
  section: string | null,
  readsBody = false
): RouteRegistration {
  return {
    route,
    methods,
    auth,
    rateClass,
    idempotency,
    section,
    response: UNMODELED_SCHEMA,
    ...(readsBody ? { body: UNMODELED_SCHEMA } : {}),
  };
}

/** Every route under `/api/v1`, as the pipeline declares it. */
export const ROUTE_REGISTRY: readonly RouteRegistration[] = [
  entry("/api/v1/addons", ["GET"], "optional", "read.normal", "none", "§3.6", false),
  // OP-143 §1/§9.2: the admin namespace's one route so far; the rule in
  // `admin-route-conformance.test.ts` holds every later admin route to the same
  // `admin` label, `admin` rate class and §9.x section.
  entry("/api/v1/admin/invitations", ["POST"], "admin", "admin", "required", "§9.2", true),
  // OP-146 §9.4: the notification console. Routing and copy are policy that live
  // sends point at, so every PATCH is versioned and audited; the reads publish
  // the catalogue, the impact estimate and the transport's drift state.
  entry(
    "/api/v1/admin/notification-templates",
    ["GET", "POST"],
    "admin",
    "admin",
    "none",
    "§9.4",
    true
  ),
  entry(
    "/api/v1/admin/notification-templates/:templateId",
    ["PATCH"],
    "admin",
    "admin",
    "none",
    "§9.4",
    true
  ),
  entry(
    "/api/v1/admin/notification-templates/:templateId/preview",
    ["POST"],
    "admin",
    "admin",
    "none",
    "§9.4",
    true
  ),
  entry(
    "/api/v1/admin/notification-templates/:templateId/test-send",
    ["POST"],
    "admin",
    "admin",
    "none",
    "§9.4",
    true
  ),
  entry("/api/v1/admin/notification-types", ["GET"], "admin", "admin", "none", "§9.4", false),
  entry(
    "/api/v1/admin/notification-types/:typeKey",
    ["PATCH"],
    "admin",
    "admin",
    "none",
    "§9.4",
    true
  ),
  entry(
    "/api/v1/admin/notification-types/:typeKey/impact",
    ["GET"],
    "admin",
    "admin",
    "none",
    "§9.4",
    false
  ),
  entry("/api/v1/admin/transport/health", ["GET"], "admin", "admin", "none", "§9.4", false),
  // OP-147 §9.5: the deliverability support surface. The ledger reads are
  // role-and-2FA gated like every admin route; the two mutations carry §9.1's
  // reason and one audit row each.
  entry("/api/v1/admin/notification-dispatches", ["GET"], "admin", "admin", "none", "§9.5", false),
  entry(
    "/api/v1/admin/notification-dispatches/summary",
    ["GET"],
    "admin",
    "admin",
    "none",
    "§9.5",
    false
  ),
  entry(
    "/api/v1/admin/notification-suppressions",
    ["GET"],
    "admin",
    "admin",
    "none",
    "§9.5",
    false
  ),
  entry(
    "/api/v1/admin/notification-suppressions/:id",
    ["DELETE"],
    "admin",
    "admin",
    "none",
    "§9.5",
    true
  ),
  entry("/api/v1/admin/notifications:resend", ["POST"], "admin", "admin", "none", "§9.5", true),
  // OP-148 §9.6: the pipeline console. Health is the read an operator polls for
  // "is the worker keeping up?"; the bounded requeue, the registry write and the
  // guarded promotion are audited `admin` mutations (§9.1 reason on each).
  entry("/api/v1/admin/pipeline/health", ["GET"], "admin", "admin", "none", "§9.6", false),
  entry("/api/v1/admin/pipeline/requeue", ["POST"], "admin", "admin", "none", "§9.6", true),
  entry("/api/v1/admin/face-models", ["GET"], "admin", "admin", "none", "§9.6", false),
  entry("/api/v1/admin/face-models/:modelKey", ["PATCH"], "admin", "admin", "none", "§9.6", true),
  entry(
    "/api/v1/admin/face-models/:modelKey/promote",
    ["POST"],
    "admin",
    "admin",
    "none",
    "§9.6",
    true
  ),
  // OP-145 §9.3: the pricing console. Plans are policy that live subscriptions
  // point at, so every write is an audited `admin` mutation; the plan DELETE
  // exists only to refuse (§9.3 "Plans are never deleted"). The list read is the
  // one surface that serves the stored `prices[].externalRefs` (ADR-1009).
  entry("/api/v1/admin/plans", ["GET"], "admin", "admin", "none", "§9.3", false),
  entry(
    "/api/v1/admin/plans/:planKey",
    ["PATCH", "DELETE"],
    "admin",
    "admin",
    "none",
    "§9.3",
    true
  ),
  entry(
    "/api/v1/admin/plans/:planKey/prices/:priceKey",
    ["PATCH"],
    "admin",
    "admin",
    "none",
    "§9.3",
    true
  ),
  entry(
    "/api/v1/admin/tenants/:tenantId/entitlement-grants",
    ["POST"],
    "admin",
    "admin",
    "none",
    "§9.3",
    true
  ),
  entry(
    "/api/v1/admin/tenants/:tenantId/entitlement-grants/:grantId",
    ["DELETE"],
    "admin",
    "admin",
    "none",
    "§9.3",
    true
  ),
  entry("/api/v1/admin/tenants", ["GET"], "admin", "admin", "none", "§9.2", false),
  entry(
    "/api/v1/admin/tenants/:tenantId",
    ["GET", "PATCH"],
    "admin",
    "admin",
    "none",
    "§9.2",
    true
  ),
  entry("/api/v1/admin/users", ["GET"], "admin", "admin", "none", "§9.2", false),
  // OP-149 §9.7: the billing-ops surface. The two reads are the dunning cohort
  // and the webhook inbox; the four mutations are §9.1 admin mutations (a
  // reason and one audit row each), and the operator's PATCH is the C6
  // validator's route.
  entry("/api/v1/admin/subscriptions", ["GET", "POST"], "admin", "admin", "none", "§9.7", true),
  entry(
    "/api/v1/admin/subscriptions/:subscriptionId",
    ["PATCH"],
    "admin",
    "admin",
    "none",
    "§9.7",
    true
  ),
  entry(
    "/api/v1/admin/subscriptions/:subscriptionId/credit",
    ["POST"],
    "admin",
    "admin",
    "none",
    "§9.7",
    true
  ),
  entry("/api/v1/admin/webhook-events", ["GET"], "admin", "admin", "none", "§9.7", false),
  entry(
    "/api/v1/admin/webhook-events/:eventId/replay",
    ["POST"],
    "admin",
    "admin",
    "none",
    "§9.7",
    true
  ),
  entry("/api/v1/admin/billing/reconciliation", ["GET"], "admin", "admin", "none", "§9.7", false),
  // OP-150 §9.8: the DSR queue. The list is the operator's SLA-ordered page; the
  // status patch and the counted execute are §9.1 admin mutations (one audit row
  // each, execute's `reason` required).
  entry("/api/v1/admin/data-requests", ["GET"], "admin", "admin", "none", "§9.8", false),
  entry("/api/v1/admin/data-requests/:id", ["PATCH"], "admin", "admin", "none", "§9.8", true),
  entry(
    "/api/v1/admin/data-requests/:id/execute",
    ["POST"],
    "admin",
    "admin",
    "none",
    "§9.8",
    true
  ),
  // OP-151 §9.9: the audit browser is read-only by design — one `GET`, and
  // `admin-audit-log-registry.test.ts` refuses every mutating method on an
  // audit-log path. §9.10 is the one settings document: a read publishing its
  // `updatedAt` ETag and an `If-Match`-guarded, reasoned, audited patch.
  entry("/api/v1/admin/audit-logs", ["GET"], "admin", "admin", "none", "§9.9", false),
  entry("/api/v1/admin/settings", ["GET", "PATCH"], "admin", "admin", "none", "§9.10", true),
  // OP-152 §9.11: the platform dashboard. Three rollup reads plus the audited
  // rollup trigger the e2e journey needs (the cron secret is not reachable from
  // a spec), so every figure comes from `analyticsDaily` (ADR-1023 §D10).
  entry("/api/v1/admin/analytics/overview", ["GET"], "admin", "admin", "none", "§9.11", false),
  entry("/api/v1/admin/analytics/series", ["GET"], "admin", "admin", "none", "§9.11", false),
  entry("/api/v1/admin/analytics/top-tenants", ["GET"], "admin", "admin", "none", "§9.11", false),
  entry("/api/v1/admin/analytics/rollup", ["POST"], "admin", "admin", "none", "§9.11", true),
  entry("/api/v1/admin/users/:userId", ["GET", "PATCH"], "admin", "admin", "none", "§9.2", true),
  entry("/api/v1/admin/users/:userId/ban", ["POST"], "admin", "admin", "none", "§9.2", true),
  entry("/api/v1/admin/users/:userId/unban", ["POST"], "admin", "admin", "none", "§9.2", true),
  entry("/api/v1/echo", ["POST"], "optional", "write.normal", "optional", "§4.2", true),
  entry(
    "/api/v1/events/:eventId/access-links/:slug/qr",
    ["GET"],
    "user",
    "read.normal",
    "none",
    "§4.2",
    false
  ),
  entry(
    "/api/v1/events/:eventId/access-links:rotate",
    ["POST"],
    "user",
    "write.normal",
    "none",
    "§4.2",
    true
  ),
  entry("/api/v1/events/:eventId/archive", ["POST"], "user", "write.normal", "none", "§4.1", false),
  entry(
    "/api/v1/events/:eventId/assets/branding",
    ["POST"],
    "user",
    "write.normal",
    "none",
    "§2.1",
    false
  ),
  entry(
    "/api/v1/events/:eventId",
    ["GET", "PATCH", "DELETE"],
    "user",
    "read.normal",
    "none",
    "§4.1",
    true
  ),
  entry(
    "/api/v1/events/:eventId/upload-window:extend",
    ["POST"],
    "user",
    "write.normal",
    "none",
    "§4.1",
    true
  ),
  entry("/api/v1/health/ready", ["GET"], "optional", "read.normal", "none", "§0.2", false),
  entry("/api/v1/health", ["GET"], "optional", "read.normal", "none", "§0.2", false),
  entry(
    "/api/v1/internal/cron/account-deletion-purge",
    ["POST"],
    "internal",
    "internal",
    "none",
    "§10.2",
    false
  ),
  entry(
    "/api/v1/internal/cron/analytics-rollup",
    ["POST"],
    "internal",
    "internal",
    "none",
    "§10.2",
    false
  ),
  entry(
    "/api/v1/internal/cron/attendee-no-match-check",
    ["POST"],
    "internal",
    "internal",
    "none",
    "§10.2",
    false
  ),
  entry(
    "/api/v1/internal/cron/billing-reconcile",
    ["POST"],
    "internal",
    "internal",
    "none",
    "§10.2",
    false
  ),
  entry(
    "/api/v1/internal/cron/counter-reconcile",
    ["POST"],
    "internal",
    "internal",
    "none",
    "§10.2",
    false
  ),
  entry(
    "/api/v1/internal/cron/dsr-sla-check",
    ["POST"],
    "internal",
    "internal",
    "none",
    "§10.2",
    false
  ),
  entry(
    "/api/v1/internal/cron/dunning-reminders",
    ["POST"],
    "internal",
    "internal",
    "none",
    "§10.2",
    false
  ),
  entry("/api/v1/internal/cron/dunning", ["POST"], "internal", "internal", "none", "§10.2", false),
  entry(
    "/api/v1/internal/cron/event-window-sweep",
    ["POST"],
    "internal",
    "internal",
    "none",
    "§10.2",
    false
  ),
  entry(
    "/api/v1/internal/cron/invitation-expiry",
    ["POST"],
    "internal",
    "internal",
    "none",
    "§10.2",
    false
  ),
  entry(
    "/api/v1/internal/cron/notification-digest-flush",
    ["GET", "POST"],
    "internal",
    "internal",
    "none",
    "§10.2",
    false
  ),
  entry(
    "/api/v1/internal/cron/notification-dispatch-retry",
    ["GET", "POST"],
    "internal",
    "internal",
    "none",
    "§10.2",
    false
  ),
  entry(
    "/api/v1/internal/cron/notification-fanout",
    ["GET", "POST"],
    "internal",
    "internal",
    "none",
    "§10.2",
    false
  ),
  entry(
    "/api/v1/internal/cron/pipeline-indexed-check",
    ["POST"],
    "internal",
    "internal",
    "none",
    "§10.2",
    false
  ),
  entry(
    "/api/v1/internal/cron/pipeline-sweep",
    ["POST"],
    "internal",
    "internal",
    "none",
    "§10.2",
    false
  ),
  entry(
    "/api/v1/internal/cron/quiet-hours-release",
    ["GET", "POST"],
    "internal",
    "internal",
    "none",
    "§10.2",
    false
  ),
  entry(
    "/api/v1/internal/cron/renewal-reminders",
    ["POST"],
    "internal",
    "internal",
    "none",
    "§10.2",
    false
  ),
  entry(
    "/api/v1/internal/cron/retention-purge",
    ["POST"],
    "internal",
    "internal",
    "none",
    "§10.2",
    false
  ),
  entry(
    "/api/v1/internal/cron/retention-warnings",
    ["POST"],
    "internal",
    "internal",
    "none",
    "§10.2",
    false
  ),
  entry(
    "/api/v1/internal/cron/sample",
    ["GET", "POST"],
    "internal",
    "internal",
    "none",
    "§10.2",
    false
  ),
  entry(
    "/api/v1/internal/cron/scheduled-plan-changes",
    ["POST"],
    "internal",
    "internal",
    "none",
    "§10.2",
    false
  ),
  entry(
    "/api/v1/internal/cron/tenant-isolation-audit",
    ["POST"],
    "internal",
    "internal",
    "none",
    "§10.2",
    false
  ),
  entry(
    "/api/v1/internal/cron/upload-session-sweep",
    ["POST"],
    "internal",
    "internal",
    "none",
    "§10.2",
    false
  ),
  entry(
    "/api/v1/internal/cron/usage-threshold-check",
    ["POST"],
    "internal",
    "internal",
    "none",
    "§10.2",
    false
  ),
  entry(
    "/api/v1/internal/cron/verification-nudge",
    ["POST"],
    "internal",
    "internal",
    "none",
    "§10.2",
    false
  ),
  entry(
    "/api/v1/internal/cron/webhook-projection-sweep",
    ["POST"],
    "internal",
    "internal",
    "none",
    "§10.2",
    false
  ),
  entry("/api/v1/internal/domain-events", ["POST"], "internal", "internal", "none", "§7.7", false),
  entry(
    "/api/v1/internal/media/derivative-complete",
    ["POST"],
    "internal",
    "internal",
    "none",
    "§10.3",
    false
  ),
  entry(
    "/api/v1/internal/worker/heartbeat",
    ["POST"],
    "internal",
    "internal",
    "none",
    "§10.3",
    false
  ),
  entry("/api/v1/internal/worker/report", ["POST"], "internal", "internal", "none", "§10.3", false),
  entry(
    "/api/v1/invitations/:token/accept",
    ["POST"],
    "optional",
    "write.normal",
    "none",
    "§2.3",
    false
  ),
  entry(
    "/api/v1/invitations/:token/reject",
    ["POST"],
    "optional",
    "write.normal",
    "none",
    "§2.3",
    false
  ),
  entry("/api/v1/invitations/:token", ["GET"], "optional", "read.normal", "none", "§2.3", false),
  entry(
    "/api/v1/legal/policies/current",
    ["GET"],
    "optional",
    "read.normal",
    "none",
    "§8.2",
    false
  ),
  entry(
    "/api/v1/me/attendee-sessions:claim",
    ["POST"],
    "user",
    "write.normal",
    "none",
    "§6.7",
    false
  ),
  entry("/api/v1/me/consents/acknowledge", ["POST"], "user", "write.normal", "none", "§8.2", true),
  entry("/api/v1/me/consents", ["GET"], "user", "read.normal", "none", "§8.2", false),
  entry("/api/v1/me/data-requests/:id", ["GET"], "user", "read.normal", "none", "§8.1", false),
  // §8.1's 5/day principal allowance is not a §0.11 table row, so the registry
  // records the documented class for a POST; the stricter limiter is the route's.
  entry(
    "/api/v1/me/data-requests",
    ["GET", "POST"],
    "user",
    "write.normal",
    "required",
    "§8.1",
    true
  ),
  entry("/api/v1/me/deletion", ["POST", "DELETE"], "user", "write.normal", "none", "§1.4", true),
  entry("/api/v1/me/events", ["GET"], "user", "read.normal", "none", "§6.7", false),
  entry(
    "/api/v1/me/invitations/:invitationId/accept",
    ["POST"],
    "user",
    "write.normal",
    "none",
    "§2.3",
    false
  ),
  entry(
    "/api/v1/me/invitations/:invitationId/reject",
    ["POST"],
    "user",
    "write.normal",
    "none",
    "§2.3",
    false
  ),
  entry(
    "/api/v1/me/notification-preferences",
    ["GET", "PATCH"],
    "user",
    "read.normal",
    "none",
    "§7.4",
    true
  ),
  entry(
    "/api/v1/me/notifications/:id/actions/:actionKey",
    ["POST"],
    "user",
    "write.normal",
    "none",
    "§7.3",
    false
  ),
  entry(
    "/api/v1/me/notifications/:id/read",
    ["POST"],
    "user",
    "write.normal",
    "none",
    "§7.1",
    false
  ),
  entry("/api/v1/me/notifications/:id", ["DELETE"], "user", "write.normal", "none", "§7.1", false),
  entry(
    "/api/v1/me/notifications/read-all",
    ["POST"],
    "user",
    "write.normal",
    "none",
    "§7.1",
    true
  ),
  entry("/api/v1/me/notifications", ["GET"], "user", "read.normal", "none", "§7.1", false),
  entry(
    "/api/v1/me/notifications/unread-count",
    ["GET"],
    "user",
    "read.hot",
    "none",
    "§7.2",
    false
  ),
  entry(
    "/api/v1/me/push-tokens/:tokenId",
    ["DELETE"],
    "user",
    "write.normal",
    "none",
    "§1.2",
    false
  ),
  entry("/api/v1/me/push-tokens", ["GET", "POST"], "user", "write.normal", "none", "§1.2", true),
  entry("/api/v1/me", ["GET", "PATCH"], "user", "read.normal", "none", "§1.2", true),
  entry(
    "/api/v1/me/sessions/:sessionId",
    ["DELETE"],
    "user",
    "write.normal",
    "none",
    "§1.3",
    false
  ),
  entry("/api/v1/me/sessions", ["GET"], "user", "read.normal", "none", "§1.3", false),
  entry("/api/v1/me/sessions:revoke-all", ["POST"], "user", "write.normal", "none", "§1.3", true),
  entry(
    "/api/v1/me/whatsapp-capability:probe",
    ["POST"],
    "user",
    "write.normal",
    "none",
    "§1.1",
    false
  ),
  entry("/api/v1/media/signed-urls", ["POST"], "optional", "media.sign", "none", "§5.6", true),
  entry("/api/v1/notification-types", ["GET"], "user", "read.normal", "none", "§7.6", false),
  entry(
    "/api/v1/notifications/unsubscribe/:token",
    ["GET", "POST"],
    "optional",
    "read.normal",
    "none",
    "§7.5",
    false
  ),
  entry(
    "/api/v1/p/attendee-sessions/current",
    ["GET"],
    "attendee",
    "public.gallery",
    "none",
    "§1.5",
    false
  ),
  entry(
    "/api/v1/p/attendee-sessions",
    ["POST"],
    "optional",
    "attendee.session",
    "none",
    "§1.5",
    true
  ),
  entry("/api/v1/p/downloads/:downloadId", ["GET"], "attendee", "read.hot", "none", "§6.6", false),
  entry(
    "/api/v1/p/events/:slug/consent",
    ["POST", "DELETE"],
    "attendee",
    "write.normal",
    "none",
    "§6.2",
    true
  ),
  entry(
    "/api/v1/p/events/:slug/downloads",
    ["POST"],
    "attendee",
    "write.normal",
    "required",
    "§6.6",
    true
  ),
  entry("/api/v1/p/events/:slug/gallery", ["GET"], "attendee", "read.hot", "none", "§6.5", false),
  entry(
    "/api/v1/p/events/:slug/gallery:seen",
    ["POST"],
    "attendee",
    "write.normal",
    "none",
    "§6.5",
    false
  ),
  entry(
    "/api/v1/p/events/:slug/images/:imageId/original-url",
    ["POST"],
    "attendee",
    "media.sign",
    "none",
    "§6.6",
    false
  ),
  entry(
    "/api/v1/p/events/:slug/images/:imageId/preview-url",
    ["POST"],
    "attendee",
    "media.sign",
    "none",
    "§6.6",
    false
  ),
  entry(
    "/api/v1/p/events/:slug/liveness/challenges",
    ["POST"],
    "attendee",
    "liveness.challenge",
    "none",
    "§6.3",
    false
  ),
  entry("/api/v1/p/events/:slug/me", ["GET"], "attendee", "read.hot", "none", "§6.4", false),
  entry("/api/v1/p/events/:slug", ["GET"], "optional", "public.gallery", "none", "§6.1", false),
  entry(
    "/api/v1/p/events/:slug/selfies/:selfieId/confirm",
    ["POST"],
    "attendee",
    "write.normal",
    "none",
    "§6.3",
    false
  ),
  entry(
    "/api/v1/p/events/:slug/selfies",
    ["POST"],
    "attendee",
    "selfie.submit",
    "required",
    "§6.3",
    true
  ),
  entry(
    "/api/v1/p/events/:slug/selfies/uploads",
    ["POST"],
    "attendee",
    "selfie.submit",
    "none",
    "§6.3",
    true
  ),
  entry(
    "/api/v1/p/events/:slug/selfies:reuse",
    ["POST"],
    "attendee",
    "selfie.submit",
    "none",
    "§6.3",
    true
  ),
  entry(
    "/api/v1/p/matches/:matchId/hide",
    ["POST"],
    "attendee",
    "write.normal",
    "none",
    "§6.5",
    false
  ),
  entry("/api/v1/p/selfies/reusable", ["GET"], "user", "public.gallery", "none", "§6.3", false),
  entry("/api/v1/plans", ["GET"], "optional", "read.normal", "none", "§3.1", false),
  entry(
    "/api/v1/tenants/:tenantId/analytics",
    ["GET"],
    "user",
    "read.normal",
    "none",
    "§4.5",
    false
  ),
  entry(
    "/api/v1/tenants/:tenantId/assets/branding",
    ["POST"],
    "user",
    "write.normal",
    "none",
    "§2.1",
    false
  ),
  entry(
    "/api/v1/tenants/:tenantId/billing/addons",
    ["POST"],
    "user",
    "write.normal",
    "required",
    "§3.6",
    true
  ),
  entry(
    "/api/v1/tenants/:tenantId/billing/cancel",
    ["POST"],
    "user",
    "write.normal",
    "none",
    "§3.3",
    true
  ),
  entry(
    "/api/v1/tenants/:tenantId/billing/checkout",
    ["POST"],
    "user",
    "write.normal",
    "required",
    "§3.3",
    true
  ),
  entry(
    "/api/v1/tenants/:tenantId/billing/downgrade",
    ["POST"],
    "user",
    "write.normal",
    "none",
    "§3.3",
    true
  ),
  entry(
    "/api/v1/tenants/:tenantId/billing/invoices/:invoiceNumber",
    ["GET"],
    "user",
    "read.normal",
    "none",
    "§3.4",
    false
  ),
  entry(
    "/api/v1/tenants/:tenantId/billing/retry-charge",
    ["POST"],
    "user",
    "write.normal",
    "required",
    "§3.3",
    false
  ),
  entry(
    "/api/v1/tenants/:tenantId/billing/scheduled-change",
    ["DELETE"],
    "user",
    "write.normal",
    "none",
    "§3.3",
    false
  ),
  entry(
    "/api/v1/tenants/:tenantId/billing/transactions",
    ["GET"],
    "user",
    "read.normal",
    "none",
    "§3.4",
    false
  ),
  entry(
    "/api/v1/tenants/:tenantId/billing/upgrade",
    ["POST"],
    "user",
    "write.normal",
    "required",
    "§3.3",
    false
  ),
  entry(
    "/api/v1/tenants/:tenantId/entitlements",
    ["GET"],
    "user",
    "read.normal",
    "none",
    "§3.5",
    false
  ),
  entry(
    "/api/v1/tenants/:tenantId/events/:eventId/images/:imageId/reprocess",
    ["POST"],
    "user",
    "write.normal",
    "none",
    "§4.4",
    false
  ),
  entry(
    "/api/v1/tenants/:tenantId/events/:eventId/images/:imageId",
    ["PATCH", "DELETE"],
    "user",
    "write.normal",
    "none",
    "§4.4",
    true
  ),
  entry(
    "/api/v1/tenants/:tenantId/events/:eventId/images",
    ["GET"],
    "user",
    "read.normal",
    "none",
    "§4.4",
    false
  ),
  entry(
    "/api/v1/tenants/:tenantId/events/:eventId/images:reprocess-failed",
    ["POST"],
    "user",
    "write.normal",
    "none",
    "§4.4",
    false
  ),
  entry(
    "/api/v1/tenants/:tenantId/events/:eventId/invitations/:invitationId",
    ["DELETE"],
    "user",
    "write.normal",
    "none",
    "§2.3",
    false
  ),
  entry(
    "/api/v1/tenants/:tenantId/events/:eventId/invitations",
    ["GET", "POST"],
    "user",
    "read.normal",
    "required",
    "§2.3",
    true
  ),
  entry(
    "/api/v1/tenants/:tenantId/events/:eventId/members/:userId",
    ["DELETE"],
    "user",
    "write.normal",
    "none",
    "§4.3",
    false
  ),
  entry(
    "/api/v1/tenants/:tenantId/events/:eventId/members",
    ["GET"],
    "user",
    "read.normal",
    "none",
    "§4.3",
    false
  ),
  entry(
    "/api/v1/tenants/:tenantId/events/:eventId",
    ["GET"],
    "user",
    "read.normal",
    "none",
    "§4.1",
    false
  ),
  entry(
    "/api/v1/tenants/:tenantId/events/:eventId/uploads/:uploadSessionId/complete",
    ["POST"],
    "user",
    "upload.complete",
    "required",
    "§5.3",
    true
  ),
  entry(
    "/api/v1/tenants/:tenantId/events/:eventId/uploads/batch-resolve",
    ["POST"],
    "user",
    "upload.resolve",
    "none",
    "§5.2",
    true
  ),
  entry(
    "/api/v1/tenants/:tenantId/events/:eventId/uploads/batches/:batchId",
    ["GET"],
    "user",
    "read.normal",
    "none",
    "§5.5",
    false
  ),
  entry(
    "/api/v1/tenants/:tenantId/events/:eventId/uploads/multipart/:uploadId/complete",
    ["POST"],
    "user",
    "upload.complete",
    "required",
    "§5.4",
    true
  ),
  entry(
    "/api/v1/tenants/:tenantId/events/:eventId/uploads/multipart/:uploadId/parts/:partNumber/sign",
    ["GET"],
    "user",
    "upload.sign",
    "none",
    "§5.4",
    false
  ),
  entry(
    "/api/v1/tenants/:tenantId/events/:eventId/uploads/multipart/:uploadId/parts",
    ["GET"],
    "user",
    "read.normal",
    "none",
    "§5.4",
    false
  ),
  entry(
    "/api/v1/tenants/:tenantId/events/:eventId/uploads/multipart/:uploadId",
    ["DELETE"],
    "user",
    "write.normal",
    "none",
    "§5.4",
    false
  ),
  entry(
    "/api/v1/tenants/:tenantId/events/:eventId/uploads/multipart",
    ["POST"],
    "user",
    "write.normal",
    "none",
    "§5.4",
    true
  ),
  entry(
    "/api/v1/tenants/:tenantId/events/:eventId/uploads/params",
    ["POST"],
    "user",
    "upload.complete",
    "required",
    "§5.3",
    true
  ),
  entry(
    "/api/v1/tenants/:tenantId/events/:eventId/uploads:link",
    ["POST"],
    "user",
    "write.normal",
    "none",
    "§5.3",
    true
  ),
  entry(
    "/api/v1/tenants/:tenantId/events",
    ["GET", "POST"],
    "user",
    "read.normal",
    "required",
    "§4.1",
    true
  ),
  entry(
    "/api/v1/tenants/:tenantId/events:validate",
    ["POST"],
    "user",
    "write.normal",
    "none",
    "§4.1",
    true
  ),
  entry(
    "/api/v1/tenants/:tenantId/members/:userId",
    ["PATCH", "DELETE"],
    "user",
    "write.normal",
    "none",
    "§2.2",
    true
  ),
  entry("/api/v1/tenants/:tenantId/members", ["GET"], "user", "read.normal", "none", "§2.2", false),
  entry("/api/v1/tenants/:tenantId", ["GET", "PATCH"], "user", "read.normal", "none", "§2.1", true),
  entry(
    "/api/v1/tenants/:tenantId/subscription/history",
    ["GET"],
    "user",
    "read.normal",
    "none",
    "§3.2",
    false
  ),
  entry(
    "/api/v1/tenants/:tenantId/subscription",
    ["GET"],
    "user",
    "read.normal",
    "none",
    "§3.2",
    false
  ),
  entry("/api/v1/tenants/:tenantId/usage", ["GET"], "user", "read.normal", "none", "§3.5", false),
  entry(
    "/api/v1/test-support/attendee-matches",
    ["POST"],
    "test_only",
    "none",
    "none",
    null,
    false
  ),
  entry("/api/v1/test-support/audit-logs", ["GET"], "test_only", "none", "none", null, false),
  entry("/api/v1/test-support/logs", ["GET"], "test_only", "none", "none", null, false),
  entry("/api/v1/test-support/otp", ["GET"], "test_only", "none", "none", null, false),
  entry("/api/v1/test-support/platform-role", ["POST"], "test_only", "none", "none", null, true),
  entry("/api/v1/test-support/storage/:token", ["PUT"], "test_only", "none", "none", null, false),
  entry("/api/v1/uploads/config", ["GET"], "user", "read.normal", "none", "§5.1", false),
  entry("/api/v1/webhooks/:provider", ["POST"], "webhook", "webhook", "none", "§10.1", false),
  entry("/api/v1/webhooks/novu", ["POST"], "webhook", "webhook", "none", "§10.1", false),
];

/** The required fields of a registration; `body` is optional by design. */
const REQUIRED_FIELDS = [
  "route",
  "methods",
  "auth",
  "rateClass",
  "idempotency",
  "section",
  "response",
] as const;

/** The methods that never read a request body. */
const BODYLESS_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);

/** The declared auth labels, as a set for membership tests. */
const AUTH_LABEL_SET: ReadonlySet<string> = new Set(AUTH_LABELS);

/** The declared rate classes, as a set for membership tests. */
const RATE_CLASS_SET: ReadonlySet<string> = new Set(RATE_CLASSES);

/** The declared idempotency modes, as a set for membership tests. */
const IDEMPOTENCY_MODE_SET: ReadonlySet<string> = new Set(IDEMPOTENCY_MODES);

/** A contract section reference: `§1.2`. */
const SECTION_REFERENCE = /^§\d+(\.\d+)*$/;

/**
 * Convert a `route.ts` path into the pipeline's colon template.
 *
 * Only a file whose basename is exactly `route.ts` is a route module; a
 * `_lib/*-route.ts` helper answers `""`, so it never enters the `/api/v1`
 * surface. A file that is not under `app/api/` also answers `""`.
 *
 * @param file - A repository-relative path.
 * @returns The template, or `""` when the file is not a route module.
 */
export function routeTemplateFromFile(file: string): string {
  const normalised = file.split("\\").join("/");
  if (normalised.slice(normalised.lastIndexOf("/") + 1) !== "route.ts") {
    return "";
  }

  const marker = normalised.indexOf("/app/api/");
  if (marker < 0) {
    return "";
  }

  const relative = normalised.slice(marker + "/app".length, normalised.length - "/route.ts".length);
  return relative.replace(/\[([^\]]+)\]/g, ":$1");
}

/**
 * Compare the route modules a glob found with the registry's declarations.
 *
 * @param input - The route files and the registrations to judge.
 * @returns One violation per drift, each naming the route it concerns.
 */
export function checkRouteRegistry(input: RouteRegistryInput): readonly RegistryViolation[] {
  const violations: RegistryViolation[] = [];

  const files = new Map<string, readonly HttpMethod[]>();
  for (const source of input.routes) {
    const template = routeTemplateFromFile(source.file);
    if (template.startsWith("/api/v1/")) {
      files.set(template, source.methods);
    }
  }

  const counts = new Map<string, number>();
  for (const registration of input.registrations) {
    counts.set(registration.route, (counts.get(registration.route) ?? 0) + 1);
  }

  // A duplicate is reported only between registrations that are otherwise
  // complete: an incomplete entry already reds on its own cause, and two
  // fixture entries that each omit a different field are a missing-field case,
  // not a duplication one (the completeness spec pins exactly that).
  const completeCounts = new Map<string, number>();

  for (const registration of input.registrations) {
    const fields: Record<string, unknown> = { ...registration };
    const route = registration.route;
    let complete = true;

    for (const field of REQUIRED_FIELDS) {
      if (fields[field] === undefined) {
        complete = false;
        violations.push({
          code: "missing_field",
          route,
          detail: `${route}: missing required field "${field}"`,
        });
      }
    }
    if (!complete) {
      continue;
    }
    completeCounts.set(route, (completeCounts.get(route) ?? 0) + 1);

    if (!AUTH_LABEL_SET.has(String(fields.auth))) {
      violations.push({
        code: "invalid_field_value",
        route,
        detail: `${route}: auth "${String(fields.auth)}" is not a declared label`,
      });
    }
    if (!RATE_CLASS_SET.has(String(fields.rateClass))) {
      violations.push({
        code: "invalid_field_value",
        route,
        detail: `${route}: rate class "${String(fields.rateClass)}" is not a contract §0.11 class`,
      });
    }
    if (!IDEMPOTENCY_MODE_SET.has(String(fields.idempotency))) {
      violations.push({
        code: "invalid_field_value",
        route,
        detail: `${route}: idempotency "${String(fields.idempotency)}" is not a declared mode`,
      });
    }

    const section = fields.section;
    if (fields.auth === "test_only") {
      if (section !== null) {
        violations.push({
          code: "malformed_section",
          route,
          detail: `${route}: a test_only route must not cite a contract section`,
        });
      }
    } else if (typeof section !== "string" || !SECTION_REFERENCE.test(section)) {
      violations.push({
        code: "malformed_section",
        route,
        detail: `${route}: section "${String(section)}" is not a §-prefixed contract number`,
      });
    }

    const methods = fields.methods;
    const declaredMethods: readonly string[] = Array.isArray(methods)
      ? (methods as readonly unknown[]).map((method) => String(method))
      : [];

    if (
      fields.body !== undefined &&
      declaredMethods.every((method) => BODYLESS_METHODS.has(method))
    ) {
      violations.push({
        code: "unexpected_request_schema",
        route,
        detail: `${route}: a request body schema is declared but no method reads a body`,
      });
    }

    const exported = files.get(route);
    if (exported !== undefined) {
      const declared = [...declaredMethods].sort().join(",");
      const present = [...exported].sort().join(",");
      if (declared !== present) {
        violations.push({
          code: "method_mismatch",
          route,
          detail: `${route}: declares ${declared} but the module exports ${present}`,
        });
      }
    }
  }

  for (const [route, count] of completeCounts) {
    if (count > 1) {
      violations.push({
        code: "duplicate_registration",
        route,
        detail: `${route}: ${String(count)} registrations for one route`,
      });
    }
  }

  for (const template of files.keys()) {
    if (!counts.has(template)) {
      violations.push({
        code: "unregistered_route",
        route: template,
        detail: `${template}: route file has no registration`,
      });
    }
  }

  for (const registration of input.registrations) {
    if (!files.has(registration.route)) {
      violations.push({
        code: "orphan_registration",
        route: registration.route,
        detail: `${registration.route}: registration has no route file`,
      });
    }
  }

  return violations;
}
