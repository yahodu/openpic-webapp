/**
 * The strict subscription-patch validator (OP-149 §3, contract §9.7, schema
 * §14.3; invariant C6).
 *
 * §9.7 restricts `PATCH /admin/subscriptions/{id}` to six fields and states the
 * C6 refusal once: any attempt to touch an event/media (or identity) field is
 * `422 forbidden_field`. A validator that silently dropped such a key would
 * answer `200` to a request that changed nothing, so the refusal is the
 * behaviour — and it is decided here, in one pure function, rather than in the
 * route.
 *
 * `reason` is the admin mutation's own field (§9.1): accepted, never echoed.
 */

/** The six fields §9.7 makes writable. */
export const SUBSCRIPTION_PATCH_FIELDS = [
  "activePlanKey",
  "currentPeriodEnd",
  "gracePeriodEndsAt",
  "pendingDueMinor",
  "scheduledChange",
  "status",
] as const;

/** The fields a billing operator must never be able to write (C6, §9.7). */
const FORBIDDEN_SUBSCRIPTION_FIELDS: ReadonlySet<string> = new Set([
  // Event and media content — the invariant C6 class.
  "eventId",
  "eventIds",
  "events",
  "eventImages",
  "imageId",
  "imageIds",
  "images",
  "mediaAssetId",
  "mediaAssets",
  "media",
  "assetKey",
  "storageKey",
  "refCount",
  // Biometric content — the §0.15 never-return class, and worse to write.
  "faceVector",
  "faceVectors",
  "faceMatch",
  "faceMatches",
  "imageFaces",
  "selfieId",
  "selfies",
  "matchCount",
  // Billing identity: a row's own identity is minted, not patched.
  "tenantId",
  "_id",
  "id",
  "externalRefs",
  "subscribedPlanKey",
  "subscribedPlanVersion",
  "paymentMethodKind",
  "createdAt",
]);

/** §14.3 `subscriptions.status`. */
const SUBSCRIPTION_STATUSES: ReadonlySet<string> = new Set([
  "incomplete",
  "active",
  "past_due",
  "downgraded",
  "cancelled",
  "expired",
]);

/** What {@link subscriptionPatchUpdate} answers. */
export type SubscriptionPatchResult =
  | { readonly ok: true; readonly update: Readonly<Record<string, unknown>> }
  | {
      readonly ok: false;
      readonly code: "forbidden_field" | "validation_failed";
      readonly fields: readonly string[];
    };

/** True for a plain, non-array object. */
function isPlainObject(value: unknown): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether one writable field carries a shape §14.3 admits. */
function isWritableShape(field: string, value: unknown): boolean {
  switch (field) {
    case "status":
      return typeof value === "string" && SUBSCRIPTION_STATUSES.has(value);
    case "activePlanKey":
      return typeof value === "string" && value !== "";
    case "currentPeriodEnd":
      return value instanceof Date;
    case "gracePeriodEndsAt":
      return value === null || value instanceof Date;
    case "pendingDueMinor":
      // Money is integer minor units: ₹499 is `49900`, never `499.0`.
      return typeof value === "number" && Number.isInteger(value) && value >= 0;
    case "scheduledChange":
      return value === null || isPlainObject(value);
    default:
      return false;
  }
}

/**
 * Decide what a subscription PATCH may write.
 *
 * @param body - The parsed PATCH body.
 * @returns The writable subset, or the refusal code and the offending keys
 *   (ascending). `forbidden_field` outranks `validation_failed`.
 */
export function subscriptionPatchUpdate(
  body: Readonly<Record<string, unknown>>
): SubscriptionPatchResult {
  const forbidden = Object.keys(body)
    .filter((key) => FORBIDDEN_SUBSCRIPTION_FIELDS.has(key))
    .sort();
  if (forbidden.length > 0) {
    return { ok: false, code: "forbidden_field", fields: forbidden };
  }

  const update: Record<string, unknown> = {};
  const invalid: string[] = [];
  for (const [key, value] of Object.entries(body)) {
    if (key === "reason") {
      continue;
    }
    if (!SUBSCRIPTION_PATCH_FIELDS.includes(key as (typeof SUBSCRIPTION_PATCH_FIELDS)[number])) {
      invalid.push(key);
      continue;
    }
    if (!isWritableShape(key, value)) {
      invalid.push(key);
      continue;
    }
    update[key] = value;
  }

  if (invalid.length > 0 || Object.keys(update).length === 0) {
    return { ok: false, code: "validation_failed", fields: invalid.sort() };
  }
  return { ok: true, update };
}
