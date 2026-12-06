import { z } from "zod";

/**
 * The shared HTTP error contract (API contract §0.15 / Appendix A).
 *
 * Every endpoint answers a failure with the same envelope, so a client can
 * branch on `error.code` alone and never parse a human message. The codes are
 * the closed set the server may emit; the transport-level status and retry
 * policy are decided server-side (see the server error catalogue).
 */

/** The closed set of error codes a response may carry. */
export const ERROR_CODES = [
  "bad_request",
  "malformed_json",
  "unauthenticated",
  "invalid_credentials",
  "payment_required",
  "forbidden",
  "not_found",
  "method_not_allowed",
  "conflict",
  "idempotency_conflict",
  "gone",
  "precondition_failed",
  "payload_too_large",
  "unsupported_media_type",
  "validation_failed",
  "locked",
  "failed_dependency",
  "rate_limited",
  "internal_error",
  "not_implemented",
  "bad_gateway",
  "service_unavailable",
  "gateway_timeout",
] as const;

/** A member of the closed {@link ERROR_CODES} set. */
export type ErrorCode = (typeof ERROR_CODES)[number];

/**
 * Auth-guard codes (contract Appendix A.1).
 *
 * They live in their own closed set rather than in {@link ERROR_CODES} because
 * the server error catalogue (`@/server/http/catalog`) pins `ERROR_CATALOG` to
 * exactly the base Appendix A rows the HTTP-pipeline story enumerated; the auth
 * codes are appended to the client-facing enum ({@link API_ERROR_CODES}) and
 * transported from their own table so both remain exact. Append-only, like
 * every other code.
 *
 * OP-129 appends `attendee_session_expired` (contract §1.5 / Appendix A.1,
 * `401`, details `{ recreateUrl }`): an anonymous attendee token whose session
 * lapsed is a distinct failure from a missing one, so the client can tell "your
 * 30 days are up, re-create" from "you sent nothing" (ADR-0781).
 *
 * OP-134 appends `session_claimed_by_other_user` (contract §6.7, `409`): a
 * second account presenting an `op_att` token whose data subject's photos are
 * already claimed must be refused by name, never silently accepted — the code
 * exists in no Appendix A row, so this lane owns its transport (ADR-0815).
 */
export const AUTH_ERROR_CODES = [
  "authentication_required",
  "session_expired",
  "attendee_session_expired",
  "session_claimed_by_other_user",
  "account_incomplete",
  "admin_2fa_required",
  "account_banned",
  "account_suspended",
] as const;

/** A member of the closed {@link AUTH_ERROR_CODES} set. */
export type AuthErrorCode = (typeof AUTH_ERROR_CODES)[number];

/**
 * Request-shape codes (contract Appendix A.2).
 *
 * `unknown_timezone` and `forbidden_field` are contract catalogue codes, but
 * they are not members of {@link ERROR_CODES} because the server error
 * catalogue (`@/server/http/catalog`) pins `ERROR_CATALOG` to exactly the base
 * Appendix A rows the HTTP-pipeline story enumerated. They are appended to the
 * client-facing enum ({@link API_ERROR_CODES}) and transported from their own
 * table (both `422`, non-retryable) so both stay exact. Append-only.
 *
 * OP-115 appends the two create-event request-shape refusals of contract §4.1 /
 * Appendix A.2 in the same shape: `invalid_date_range` (`422`, details
 * `{ startAt, endAt }` — `endAt` must come after `startAt`) and
 * `start_too_far_past` (`422`, the `startAt` guard at now − 30 days; details
 * unpinned by the card) (ADR-0520).
 *
 * OP-119 appends `range_too_large` (contract §4.5 / Appendix A.2, `422`,
 * `{ maxDays }`): the tenant analytics read refuses a window longer than the
 * 366-day ceiling. Appendix A.2 documents it and the document's `ErrorCode`
 * union carries it, but the executable catalogue did not (ADR-0642).
 */
export const REQUEST_SHAPE_ERROR_CODES = [
  "unknown_timezone",
  "forbidden_field",
  "invalid_date_range",
  "start_too_far_past",
  "range_too_large",
] as const;

/** A member of the closed {@link REQUEST_SHAPE_ERROR_CODES} set. */
export type RequestShapeErrorCode = (typeof REQUEST_SHAPE_ERROR_CODES)[number];

/**
 * Account-lifecycle codes (contract §1.3–§1.4, Appendix A.2).
 *
 * `confirmation_mismatch` (`422`, the `confirmEmail` guard on a deletion
 * request) and `deletion_already_executed` (`409`, a cancel after the purge
 * window elapsed) are named by the contract but are not members of
 * {@link ERROR_CODES}, which the server error catalogue pins to exactly the
 * base Appendix A rows. They are appended to the client-facing enum
 * ({@link API_ERROR_CODES}) and transported from their own table so both stay
 * exact. Append-only.
 */
export const ACCOUNT_ERROR_CODES = ["confirmation_mismatch", "deletion_already_executed"] as const;

/** A member of the closed {@link ACCOUNT_ERROR_CODES} set. */
export type AccountErrorCode = (typeof ACCOUNT_ERROR_CODES)[number];

/**
 * Notification-surface codes (contract §7.4, Appendix A.8).
 *
 * `unknown_type_key` (a `PATCH /me/notification-preferences` naming a `typeKey`
 * outside the §7.6 enumeration) and `opt_out_not_allowed` (disabling a channel
 * group the type cannot opt out of) are named by Appendix A.8 but are not
 * members of {@link ERROR_CODES}, which the server error catalogue pins to
 * exactly the base Appendix A rows. They are appended to the client-facing enum
 * ({@link API_ERROR_CODES}) and transported from their own table (both `422`,
 * non-retryable) so both stay exact. Append-only.
 */
export const NOTIFICATION_ERROR_CODES = ["unknown_type_key", "opt_out_not_allowed"] as const;

/** A member of the closed {@link NOTIFICATION_ERROR_CODES} set. */
export type NotificationErrorCode = (typeof NOTIFICATION_ERROR_CODES)[number];

/**
 * Tenancy codes (contract §2.1, Appendix A.1 `tenant_suspended` and A.4
 * `invalid_billing_contact`).
 *
 * Both are contract catalogue rows — Appendix A.1 carries
 * `tenant_suspended | 423 | no | { reason, supportUrl }` and Appendix A.4
 * carries `invalid_billing_contact | 422 | no | —`, and both are members of the
 * document's `ErrorCode` union — but neither is a member of
 * {@link ERROR_CODES}, which the server error catalogue
 * (`@/server/http/catalog`) pins to exactly the base Appendix A table. They are
 * appended to the client-facing enum ({@link API_ERROR_CODES}) and transported
 * from their own table so both stay exact. Append-only, like every other code
 * (ADR-0261).
 *
 * `cannot_demote_owner` (contract §2.2 / Appendix A.5, `409`) is appended here
 * by OP-101: it protects the workspace owner from being demoted or removed, and
 * it is likewise absent from {@link ERROR_CODES} for the same reason.
 */
export const TENANCY_ERROR_CODES = [
  "tenant_suspended",
  "invalid_billing_contact",
  "cannot_demote_owner",
] as const;

/** A member of the closed {@link TENANCY_ERROR_CODES} set. */
export type TenancyErrorCode = (typeof TENANCY_ERROR_CODES)[number];

/**
 * Entitlement-enforcement codes (contract §0.14, Appendix A.5).
 *
 * `plan_limit_exceeded` (`403`, `{ entitlementKey, limit, used, periodKey,
 * scope, reason: "plan_limit", upgradePath, requestedDays? }`) and
 * `feature_not_available` (`403`, `{ entitlementKey, upgradePath }`) are
 * contract catalogue rows, but neither is a member of {@link ERROR_CODES}, which
 * the server error catalogue pins to exactly the base Appendix A table. They are
 * appended to the client-facing enum ({@link API_ERROR_CODES}) and transported
 * from their own table so both stay exact. Append-only, like every other code.
 *
 * (`payment_required` needs no entry here: it is already a base
 * {@link ERROR_CODES} member and a `402`.)
 */
export const ENTITLEMENT_ERROR_CODES = ["plan_limit_exceeded", "feature_not_available"] as const;

/** A member of the closed {@link ENTITLEMENT_ERROR_CODES} set. */
export type EntitlementErrorCode = (typeof ENTITLEMENT_ERROR_CODES)[number];

/**
 * Event-lifecycle codes (contract §4.1, Appendix A "Table 3553").
 *
 * `event_deleting` (`409`, `{ purgeScheduledAt }`) refuses any write once a
 * delete has been confirmed and the ordered purge is scheduled, and
 * `event_already_started` (`409`) refuses a `startAt` move once the event has
 * begun. Both are contract catalogue rows that are **not** members of
 * {@link ERROR_CODES}, which the server error catalogue pins to exactly the
 * base Appendix A table — so they are appended to the client-facing enum
 * ({@link API_ERROR_CODES}) and transported from their own table, in the same
 * append-only shape as `cannot_demote_owner` (OP-117, ADR-0580).
 *
 * OP-117's review round 1 appends `retention_would_expire_immediately` (`422`,
 * `{ computedRetentionExpiresAt }`) — a date edit whose recomputed gallery
 * retention lands in the past, so the write would purge the gallery at once
 * (§4.1, Appendix A line 3556).
 *
 * OP-130 appends `event_gone` (`410`) — the public landing call's refusal for
 * an event whose ordered purge has started (§6.1). It is distinct from
 * `event_deleting` (`409`): the attendee's QR must say the content is gone, not
 * that a write is refused.
 */
export const EVENT_ERROR_CODES = [
  "event_deleting",
  "event_already_started",
  "retention_would_expire_immediately",
  "access_link_revoked",
  "event_gone",
] as const;

/** A member of the closed {@link EVENT_ERROR_CODES} set. */
export type EventErrorCode = (typeof EVENT_ERROR_CODES)[number];

/**
 * Biometric-consent codes (contract §6.2/§6.3, Appendix A.7).
 *
 * `consent_required` (`412`, `{ purpose, requiredPolicyVersion, policyUrl }`)
 * is the gate every selfie endpoint calls; `policy_version_stale` (`422`,
 * `{ currentPolicyVersion, policyUrl }`) refuses a grant naming a policy the
 * platform no longer serves; `age_confirmation_required` (`422`) refuses a grant
 * whose age confirmation is missing or false. Like the event and collaboration
 * rows they are contract catalogue codes that are **not** members of
 * {@link ERROR_CODES}, which the server error catalogue pins to exactly the base
 * Appendix A table; they are appended to the client-facing enum
 * ({@link API_ERROR_CODES}) and transported from their own table (OP-131,
 * ADR-0790). Append-only, like every other code.
 */
export const CONSENT_ERROR_CODES = [
  "consent_required",
  "policy_version_stale",
  "age_confirmation_required",
] as const;

/** A member of the closed {@link CONSENT_ERROR_CODES} set. */
export type ConsentErrorCode = (typeof CONSENT_ERROR_CODES)[number];

/**
 * Billing-checkout codes (contract §3.3, Appendix A.2/A.4).
 *
 * The seven refusals `POST /tenants/{tenantId}/billing/{checkout,upgrade,downgrade}`
 * documents: `invalid_return_url` (`422`, `{ allowedOrigins }`) for a
 * `returnUrl` off the allow-list, `plan_not_self_serve` (`422`,
 * `{ contactSalesUrl }`) for a sales-assisted tier, `subscription_already_active`
 * (`409`, `{ subscriptionId, status }`) for a workspace that already subscribes,
 * `upstream_unavailable` (`502`, retryable, `{ provider, retryAfterSeconds }`)
 * for a payment-provider failure, `not_an_upgrade` (`422`,
 * `{ currentTierRank, targetTierRank, downgradeUrl }`) for an upgrade whose
 * target rank is not higher than the current one, `not_a_downgrade` (`422`,
 * `{ currentTierRank, targetTierRank, upgradeUrl }`) for the mirror case — a
 * downgrade whose target rank is not strictly lower — and
 * `acknowledgement_required` (`422`, `{ consequences }`) for a downgrade that
 * has not acknowledged its computed consequences. Like the tenancy and
 * entitlement rows they are contract catalogue codes that are **not** members of
 * {@link ERROR_CODES}, which the server error catalogue
 * (`@/server/http/catalog`) pins to exactly the base Appendix A table. They are
 * appended to the client-facing enum ({@link API_ERROR_CODES}) and transported
 * from their own table so both stay exact. Append-only, like every other code
 * (ADR-0421).
 *
 * OP-110 appends the two self-serve refusals of §3.3 / Appendix A.4:
 * `no_pending_due` (`409`, nothing outstanding to charge) and
 * `mandate_not_chargeable` (`409`, `{ mandateStatus, recoveryAction }` for a
 * revoked or expired mandate) — the same append-only shape (ADR-0480 §7).
 */
export const BILLING_ERROR_CODES = [
  "invalid_return_url",
  "plan_not_self_serve",
  "subscription_already_active",
  "upstream_unavailable",
  "not_an_upgrade",
  "not_a_downgrade",
  "acknowledgement_required",
  "no_pending_due",
  "mandate_not_chargeable",
] as const;

/** A member of the closed {@link BILLING_ERROR_CODES} set. */
export type BillingErrorCode = (typeof BILLING_ERROR_CODES)[number];

/**
 * Media-upload codes (contract Appendix A.2).
 *
 * `file_too_large` (`413`, `{ maxBytes, actualBytes }`) is documented in
 * Appendix A.2 — the size refusal of the one byte-accepting endpoint, the
 * branding asset upload — but is not a member of {@link ERROR_CODES}, which
 * the server error catalogue pins to exactly the base Appendix A rows. It is
 * appended to the client-facing enum ({@link API_ERROR_CODES}) and transported
 * from its own table (both `413`, non-retryable) so both stay exact.
 * `upload_window_closed` (`409`, `{ uploadWindowEndsAt, canExtend }`) is the
 * OP-123 pre-check refusal for an event whose upload window has closed
 * (Appendix A row 3562; ADR-0701) and is appended in the same shape.
 * `size_mismatch` (`409`, `{ declaredBytes, storedBytes }`) is the OP-124
 * completion refusal for a stored object whose size differs from the declared
 * `bytes` by more than 1 % (contract §5.3; ADR-0721 D4).
 * Append-only, like every other code (ADR-0540).
 */
export const MEDIA_ERROR_CODES = [
  "file_too_large",
  "upload_window_closed",
  "size_mismatch",
  // OP-125 (ADR-0741): a multipart completion that acknowledges fewer parts than
  // the declared size slices into (contract §5.4); the client re-sends the gap.
  "parts_missing",
  // OP-125 (ADR-0741): the provider no longer holds the multipart series (the
  // 7-day lifecycle rule aborted it), so the client restarts from batch-resolve.
  "upload_expired",
  // OP-127 (ADR-0762 D8): a single-image reprocess of an image that is not
  // `failed` (contract §4.4); only a failed image is reprocessable.
  "not_failed",
] as const;

/** A member of the closed {@link MEDIA_ERROR_CODES} set. */
export type MediaErrorCode = (typeof MEDIA_ERROR_CODES)[number];

/**
 * Collaboration codes (contract §2.3, Appendix A.5).
 *
 * The co-organizer invitation surface refuses three states that Appendix A.5
 * documents: `invitation_already_pending` (`409`, one live invitation already
 * holds the seat and the redeemable link), `cannot_invite_self` (`422`, the
 * organizer named their own account — by user id, email or phone) and
 * `already_member` (`409`, the invitee is already an active co-organizer, so an
 * invitation would be a second row for one membership). None is a member of
 * {@link ERROR_CODES}, which the server error catalogue pins to exactly the base
 * Appendix A table, so they are appended to the client-facing enum
 * ({@link API_ERROR_CODES}) and transported from their own table, in the same
 * append-only shape as `cannot_demote_owner` (OP-120, ADR-0661).
 */
export const COLLABORATION_ERROR_CODES = [
  "invitation_already_pending",
  "cannot_invite_self",
  "already_member",
  // OP-121 (§2.3, Appendix A.5): the decision surface's four refusals.
  "invitation_revoked",
  "invitation_expired",
  "invitation_not_for_you",
  "cannot_remove_organizer",
] as const;

/** A member of the closed {@link COLLABORATION_ERROR_CODES} set. */
export type CollaborationErrorCode = (typeof COLLABORATION_ERROR_CODES)[number];

/**
 * Selfie / liveness codes (contract §6.3, Appendix A row 3587).
 *
 * `liveness_challenge_invalid` (`409`, `{ reason: "expired" | "already_used" |
 * "mismatch" }`) refuses a submit whose liveness challenge is spent, expired, or
 * bound to different evidence. Like the event, consent and collaboration rows it
 * is a contract catalogue code that is **not** a member of {@link ERROR_CODES},
 * which the server error catalogue pins to exactly the base Appendix A table, so
 * it is appended to the client-facing enum ({@link API_ERROR_CODES}) and
 * transported from its own table (OP-132, ADR-0792). Append-only.
 */
export const SELFIE_ERROR_CODES = ["liveness_challenge_invalid", "gallery_expired"] as const;

/** A member of the closed {@link SELFIE_ERROR_CODES} set. */
export type SelfieErrorCode = (typeof SELFIE_ERROR_CODES)[number];

/**
 * Data-subject-request codes (contract §8.1, Appendix A).
 *
 * `invalid_scope` (`422`, `{ eventIds }`) refuses a request that names an
 * event the caller may not reference — an anonymous attendee's scope is the
 * session's own `eventIds`.
 *
 * `invalid_verified_email` (`422`, `{ field: "verifiedEmail" }`) refuses a
 * filing whose `verifiedEmail` does not match the caller's verified address
 * (§8.1's request example, schema §20.3's subject). It is the second member the
 * OP-138 pin pack adds; a request that omits the field is never refused.
 *
 * Neither is an {@link ERROR_CODES} member, which the
 * server catalogue pins to exactly the base Appendix A table, so both are
 * appended to the client-facing enum and transported from their own table
 * (OP-138, ADR-0898 §4, ADR-0901 §2). Append-only, like every other code.
 */
export const COMPLIANCE_ERROR_CODES = ["invalid_scope", "invalid_verified_email"] as const;

/** A member of the closed {@link COMPLIANCE_ERROR_CODES} set. */
export type ComplianceErrorCode = (typeof COMPLIANCE_ERROR_CODES)[number];

/**
 * Admin-surface codes (contract §9.1, Appendix A.2/A.5).
 *
 * `reason_required` (`422`) refuses a destructive or financially material admin
 * mutation whose body carries no usable `reason` (1–500 characters), and
 * `last_admin` (`409`) refuses a demotion or ban that would leave the platform
 * with no active administrator. Neither is a member of {@link ERROR_CODES},
 * which the server error catalogue pins to exactly the base Appendix A table, so
 * they are appended to the client-facing enum and transported from their own
 * table (OP-143, ADR-1006 §D1/§D5). Append-only, like every other code.
 */
export const ADMIN_ERROR_CODES = ["reason_required", "last_admin", "setting_out_of_range"] as const;

/** A member of the closed {@link ADMIN_ERROR_CODES} set. */
export type AdminErrorCode = (typeof ADMIN_ERROR_CODES)[number];

/**
 * Admin pricing-console codes (contract §9.3, Appendix A).
 *
 * `price_amount_immutable` (`422`) refuses a price patch that names
 * `amountMinor` — a sold price is referenced by live subscriptions and
 * historical invoices, so a price change is a new `priceKey` — and
 * `plan_deletion_forbidden` (`422`, `{ activeSubscriptionCount }`) refuses the
 * plan `DELETE` outright, because plans are retired with `active: false` and
 * never deleted. Neither is a member of {@link ERROR_CODES}, which the server
 * error catalogue pins to exactly the base Appendix A table, so both are
 * appended to the client-facing enum and transported from their own table
 * (OP-145, ADR-1008 §D8). Append-only, like every other code.
 */
export const ADMIN_PLAN_ERROR_CODES = [
  "price_amount_immutable",
  "plan_deletion_forbidden",
] as const;

/** A member of the closed {@link ADMIN_PLAN_ERROR_CODES} set. */
export type AdminPlanErrorCode = (typeof ADMIN_PLAN_ERROR_CODES)[number];

/**
 * Admin notification-console codes (contract §9.4, Appendix A.8).
 *
 * `template_variable_mismatch` (`422`, `{ missing, unused }`) refuses a template
 * save whose `variables[]` disagree with the copy, and `test_send_self_only`
 * (`422`) refuses a test send addressed to anyone but the acting admin. Neither
 * is a member of {@link ERROR_CODES}, which the server error catalogue pins to
 * exactly the base Appendix A table, so both are appended to the client-facing
 * enum and transported from their own table (OP-146, ADR-1010). Append-only,
 * like every other code.
 */
export const ADMIN_NOTIFICATION_ERROR_CODES = [
  "template_variable_mismatch",
  "test_send_self_only",
] as const;

/** A member of the closed {@link ADMIN_NOTIFICATION_ERROR_CODES} set. */
export type AdminNotificationErrorCode = (typeof ADMIN_NOTIFICATION_ERROR_CODES)[number];

/**
 * Admin pipeline-console codes (contract §9.6).
 *
 * `backfill_incomplete` (`409`, `{ coveragePercent, required }`) refuses a face
 * model promotion whose new embedding space has not reached 99.9 % backfill
 * coverage — the images not yet embedded would go unsearchable the moment the
 * switch moved. It is not a member of {@link ERROR_CODES}, which the server
 * error catalogue pins to exactly the base Appendix A table, so it is appended
 * to the client-facing enum and transported from its own table (OP-148).
 * Append-only, like every other code.
 */
export const ADMIN_PIPELINE_ERROR_CODES = ["backfill_incomplete"] as const;

/** A member of the closed {@link ADMIN_PIPELINE_ERROR_CODES} set. */
export type AdminPipelineErrorCode = (typeof ADMIN_PIPELINE_ERROR_CODES)[number];

/**
 * Codes a shared pipeline stage emits whose HTTP transport is defined by the
 * stage's own story (API contract §0.9) rather than by Appendix A.
 *
 * They are part of the client-facing code enum so `error.code` is a closed set,
 * but they carry no Appendix A row; the server transports them from the stage
 * that owns them (the idempotency stage).
 */
export const PIPELINE_ERROR_CODES = [
  "idempotency_in_progress",
  "idempotency_key_reuse",
  "idempotency_key_required",
  "invalid_cursor",
  "precondition_required",
  "etag_mismatch",
] as const;

/** A member of the {@link PIPELINE_ERROR_CODES} set. */
export type PipelineErrorCode = (typeof PIPELINE_ERROR_CODES)[number];

/**
 * Machine-to-machine auth codes (contract §0.3 `internal`, ADR-0028 §3).
 *
 * They live in their own closed set rather than in {@link ERROR_CODES} because
 * the server error catalogue pins `ERROR_CATALOG` to exactly the base Appendix
 * A rows; these codes are appended to the client-facing enum
 * ({@link API_ERROR_CODES}) and transported from their own table (all `401`,
 * non-retryable) so both remain exact. Append-only, like every other code.
 */
export const INTERNAL_ERROR_CODES = [
  "internal_auth_failed",
  "invalid_signature",
  "stale_signature",
] as const;

/** A member of the closed {@link INTERNAL_ERROR_CODES} set. */
export type InternalErrorCode = (typeof INTERNAL_ERROR_CODES)[number];

/**
 * Codes the edge gate (middleware) emits before the request reaches the
 * application pipeline.
 *
 * They share the client envelope but are not built through the server
 * `AppError` catalogue, which only maps the application pipeline's business
 * errors to a status/retry policy; the middleware serializes its own minimal
 * `403` response. Kept separate so the business catalogue can stay an exact,
 * exhaustively-typed table.
 */
export const EDGE_ERROR_CODES = ["csrf_failed"] as const;

/** A member of the {@link EDGE_ERROR_CODES} set. */
export type EdgeErrorCode = (typeof EDGE_ERROR_CODES)[number];

/** Every code a client-facing error envelope may carry (business + edge + auth + pipeline + internal + tenancy). */
export const API_ERROR_CODES = [
  ...ERROR_CODES,
  ...EDGE_ERROR_CODES,
  ...AUTH_ERROR_CODES,
  ...REQUEST_SHAPE_ERROR_CODES,
  ...PIPELINE_ERROR_CODES,
  ...INTERNAL_ERROR_CODES,
  ...ACCOUNT_ERROR_CODES,
  ...NOTIFICATION_ERROR_CODES,
  ...TENANCY_ERROR_CODES,
  ...ENTITLEMENT_ERROR_CODES,
  ...BILLING_ERROR_CODES,
  ...MEDIA_ERROR_CODES,
  ...EVENT_ERROR_CODES,
  ...COLLABORATION_ERROR_CODES,
  ...CONSENT_ERROR_CODES,
  ...SELFIE_ERROR_CODES,
  ...COMPLIANCE_ERROR_CODES,
  ...ADMIN_ERROR_CODES,
  ...ADMIN_PLAN_ERROR_CODES,
  ...ADMIN_NOTIFICATION_ERROR_CODES,
  ...ADMIN_PIPELINE_ERROR_CODES,
] as const;

/** A member of the {@link API_ERROR_CODES} set. */
export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

/**
 * Codes the server `AppError` may carry: the business catalogue plus the auth,
 * pipeline and internal codes. Edge codes (`csrf_failed`) are emitted by
 * middleware before the pipeline and are never raised as `AppError`s.
 */
export type AppErrorCode =
  | ErrorCode
  | AuthErrorCode
  | RequestShapeErrorCode
  | PipelineErrorCode
  | InternalErrorCode
  | AccountErrorCode
  | NotificationErrorCode
  | TenancyErrorCode
  | EntitlementErrorCode
  | BillingErrorCode
  | MediaErrorCode
  | EventErrorCode
  | CollaborationErrorCode
  | ConsentErrorCode
  | SelfieErrorCode
  | ComplianceErrorCode
  | AdminErrorCode
  | AdminPlanErrorCode
  | AdminNotificationErrorCode
  | AdminPipelineErrorCode;

/** Zod enum mirroring {@link API_ERROR_CODES}, for validating `error.code`. */
export const errorCodeSchema = z.enum(API_ERROR_CODES);

/** One offending field of a rejected request. */
export interface FieldError {
  /** Dot path to the field, e.g. `items.0.hash` (empty for a root-level issue). */
  readonly path: string;
  /** The raw Zod issue code, so a client can localise without parsing `message`. */
  readonly code: string;
  /** The human-readable issue message. */
  readonly message: string;
}

/** Zod schema for {@link FieldError}. */
export const fieldErrorSchema = z.object({
  path: z.string(),
  code: z.string(),
  message: z.string(),
});

/**
 * The machine-readable error body.
 *
 * `requestId` correlates the client's failure with the server log line and
 * `retryable` tells the client whether a retry can succeed, so neither needs
 * to be inferred from the status code.
 */
export interface ApiError {
  readonly code: ApiErrorCode;
  readonly message: string;
  /** Correlation id echoed from the `x-request-id` response header. */
  readonly requestId: string;
  /** Whether the client may retry the same request. */
  readonly retryable: boolean;
  /** Structured, non-sensitive context (e.g. `fields`, `loginUrl`). */
  readonly details?: Record<string, unknown>;
}

/** The top-level JSON envelope for every failure response. */
export interface ApiErrorEnvelope {
  readonly error: ApiError;
}

/** Zod schema for {@link ApiError}. */
export const apiErrorSchema = z.object({
  error: z.object({
    code: errorCodeSchema,
    message: z.string(),
    requestId: z.string(),
    retryable: z.boolean(),
    details: z.record(z.string(), z.unknown()).optional(),
  }),
});

/** Inferred DTO for {@link ApiErrorEnvelope}. */
export type ApiErrorEnvelopeDto = z.infer<typeof apiErrorSchema>;
