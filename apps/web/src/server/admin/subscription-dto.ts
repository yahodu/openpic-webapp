import { ObjectId } from "mongodb";
import { z } from "zod";

/**
 * The admin subscription projection (OP-149, contract §9.7 / §0.15, schema
 * §14.3).
 *
 * The billing operator's view of a `subscriptions` row: every §14.3 field
 * **except** the driver's `_id` (served as `id`) and the routing `externalRefs`,
 * which §0.15 keeps off every response. Instants are served as ISO-8601, like
 * every other admin read.
 */

/** The `subscriptions.dunning` sub-document (§14.3). */
const dunningSchema = z.object({
  attemptCount: z.number(),
  lastAttemptAt: z.string().nullable(),
  remindersSent: z.array(z.string()),
  nextReminderAt: z.string().nullable(),
});

/** One subscription, as the admin surface serves it. */
export const subscriptionRowSchema = z.object({
  id: z.string(),
  tenantId: z.string(),
  subscribedPlanKey: z.string(),
  subscribedPlanVersion: z.number(),
  activePlanKey: z.string(),
  status: z.string(),
  priceKey: z.string(),
  currency: z.string(),
  paymentMethodKind: z.string(),
  mandateStatus: z.string().nullable(),
  billingCycle: z.string(),
  currentPeriodStart: z.string().nullable(),
  currentPeriodEnd: z.string().nullable(),
  nextChargeAt: z.string().nullable(),
  gracePeriodEndsAt: z.string().nullable(),
  pendingDueMinor: z.number(),
  dunning: dunningSchema,
  cancelAt: z.string().nullable(),
  cancelledAt: z.string().nullable(),
  cancelReason: z.string().nullable(),
  scheduledChange: z.record(z.string(), z.unknown()).nullable(),
  previousSubscriptionId: z.string().nullable(),
  statusHistory: z.array(z.record(z.string(), z.unknown())),
  createdAt: z.string(),
  updatedAt: z.string(),
});

/** A projected subscription row. */
export type SubscriptionRow = z.infer<typeof subscriptionRowSchema>;

/** True for a plain, non-array object. */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Read a stored value as a string, or `""`. */
function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** Read a stored value as a string, or `null`. */
function textOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/** Render a stored instant as ISO-8601, or `null`. */
function iso(value: unknown): string | null {
  return value instanceof Date ? value.toISOString() : null;
}

/** Render a stored instant as ISO-8601, or the epoch when absent. */
function requiredIso(value: unknown): string {
  return iso(value) ?? new Date(0).toISOString();
}

/** Read a stored value as a number, or `0`. */
function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * Project one stored `subscriptions` document to the admin wire row.
 *
 * @param document - The stored document (with its driver `_id`).
 * @returns The wire row, `_id` and `externalRefs` dropped.
 */
export function projectSubscriptionRow(document: Record<string, unknown>): SubscriptionRow {
  const id = document._id;
  const dunning = (document.dunning ?? {}) as Record<string, unknown>;
  const previous = document.previousSubscriptionId;
  const history = Array.isArray(document.statusHistory) ? document.statusHistory : [];

  return {
    id: id instanceof ObjectId ? id.toHexString() : String(id),
    tenantId: text(document.tenantId),
    subscribedPlanKey: text(document.subscribedPlanKey),
    subscribedPlanVersion: count(document.subscribedPlanVersion),
    activePlanKey: text(document.activePlanKey),
    status: text(document.status),
    priceKey: text(document.priceKey),
    currency: text(document.currency),
    paymentMethodKind: text(document.paymentMethodKind),
    mandateStatus: textOrNull(document.mandateStatus),
    billingCycle: text(document.billingCycle),
    currentPeriodStart: iso(document.currentPeriodStart),
    currentPeriodEnd: iso(document.currentPeriodEnd),
    nextChargeAt: iso(document.nextChargeAt),
    gracePeriodEndsAt: iso(document.gracePeriodEndsAt),
    pendingDueMinor: count(document.pendingDueMinor),
    dunning: {
      attemptCount: count(dunning.attemptCount),
      lastAttemptAt: iso(dunning.lastAttemptAt),
      remindersSent: Array.isArray(dunning.remindersSent)
        ? dunning.remindersSent.filter((entry): entry is string => typeof entry === "string")
        : [],
      nextReminderAt: iso(dunning.nextReminderAt),
    },
    cancelAt: iso(document.cancelAt),
    cancelledAt: iso(document.cancelledAt),
    cancelReason: textOrNull(document.cancelReason),
    // Only a null or a plain object is a scheduled change; anything else the
    // store may hold is not one, and must not reach the wire.
    scheduledChange: isPlainRecord(document.scheduledChange) ? document.scheduledChange : null,
    previousSubscriptionId: previous instanceof ObjectId ? previous.toHexString() : null,
    statusHistory: history as Record<string, unknown>[],
    createdAt: requiredIso(document.createdAt),
    updatedAt: requiredIso(document.updatedAt),
  };
}
