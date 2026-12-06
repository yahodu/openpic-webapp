import { type Document } from "mongodb";
import { z } from "zod";

import { defineAdminMutation } from "@/server/admin/define-admin-mutation";
import { pathObjectId } from "@/server/admin/path-param";
import { projectSubscriptionRow, subscriptionRowSchema } from "@/server/admin/subscription-dto";
import { subscriptionPatchUpdate } from "@/server/admin/subscription-patch";
import { COLLECTIONS } from "@/server/db/collections";
import { getDb } from "@/server/db/mongo";
import { appError } from "@/server/http/errors";
import { platformRepo } from "@/server/repos";
import { systemClock } from "@/server/runtime/clock";

/**
 * `PATCH /api/v1/admin/subscriptions/{id}` — the restricted operator edit
 * (OP-149 §3, contract §9.7, schema §14.3; invariant C6).
 *
 * Six fields and a `reason`: `subscriptionPatchUpdate` decides which of them the
 * body may write and refuses an event/media field by name, and the write is one
 * `$set` plus a `statusHistory` entry when the status moves. Nothing outside
 * `subscriptions` (and the audit row §9.1 requires) is written — the I6 diff is
 * the pin on that.
 */

/** The PATCH body: every key stays loose so the validator can refuse it by name. */
const patchSubscriptionBodySchema = z.looseObject({});

/** Coerce one wire instant to a `Date`, or leave the value for the validator to refuse. */
function instantOrRaw(value: unknown): unknown {
  if (typeof value !== "string") {
    return value;
  }
  const instant = new Date(value);
  // A value that will not parse stays a string, so the validator refuses it as
  // a wrong shape rather than the route storing an `Invalid Date`.
  return Number.isNaN(instant.getTime()) ? value : instant;
}

/**
 * Turn the wire's ISO strings into the `Date`s the validator speaks.
 *
 * @param body - The parsed PATCH body.
 * @returns The body with both instants coerced where they parsed.
 */
function withDateInstants(body: Record<string, unknown>): Record<string, unknown> {
  return {
    ...body,
    ...(Object.hasOwn(body, "currentPeriodEnd")
      ? { currentPeriodEnd: instantOrRaw(body.currentPeriodEnd) }
      : {}),
    ...(Object.hasOwn(body, "gracePeriodEndsAt")
      ? { gracePeriodEndsAt: instantOrRaw(body.gracePeriodEndsAt) }
      : {}),
  };
}

export const PATCH = defineAdminMutation({
  route: "/api/v1/admin/subscriptions/:subscriptionId",
  section: "§9.7",
  action: "admin.subscription.modified",
  reason: "required",
  body: patchSubscriptionBodySchema,
  response: subscriptionRowSchema,
  mutate: async ({ session, body, reason, request }) => {
    const db = getDb();
    const subscriptionId = pathObjectId(request);

    const parsed = subscriptionPatchUpdate(withDateInstants(body));
    if (!parsed.ok) {
      throw appError(parsed.code, { details: { fields: parsed.fields } });
    }
    const update = parsed.update;

    const subscriptions = platformRepo(db).collection(COLLECTIONS.subscriptions);
    const stored = (await subscriptions.findOne(
      { _id: subscriptionId },
      { session }
    )) as Document | null;
    if (stored === null) {
      throw appError("not_found");
    }

    const now = systemClock.now();
    const set: Record<string, unknown> = { ...update, updatedAt: now };
    // §14.3 statusHistory is append-only, and only a move is a transition.
    const moved = typeof update.status === "string" && update.status !== stored.status;
    const history = moved
      ? [{ from: String(stored.status), to: update.status, at: now, reason, actor: "admin" }]
      : [];

    const written = (await subscriptions.findOneAndUpdate(
      { _id: subscriptionId },
      {
        $set: set,
        ...(history.length === 0 ? {} : { $push: { statusHistory: { $each: history } } }),
      },
      { returnDocument: "after", session }
    )) as Document | null;
    if (written === null) {
      throw appError("not_found");
    }

    return {
      body: projectSubscriptionRow(written),
      target: { kind: "subscription", id: subscriptionId.toHexString() },
      before: Object.fromEntries(Object.keys(update).map((key) => [key, stored[key]])),
      after: { ...update },
    };
  },
});
