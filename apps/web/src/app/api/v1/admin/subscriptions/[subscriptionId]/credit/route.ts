import { ObjectId, type Document } from "mongodb";
import { z } from "zod";

import { defineAdminMutation } from "@/server/admin/define-admin-mutation";
import { pathObjectId } from "@/server/admin/path-param";
import { COLLECTIONS } from "@/server/db/collections";
import { getDb } from "@/server/db/mongo";
import { appError } from "@/server/http/errors";
import { platformRepo } from "@/server/repos";
import { systemClock } from "@/server/runtime/clock";

/**
 * `POST /api/v1/admin/subscriptions/{id}/credit` — the operator's goodwill or
 * correction entry (OP-149 §4, contract §9.7, schema §14.4).
 *
 * The effect is one **append-only** `billing_transactions` row and nothing else:
 * the subscription is not touched, so a credit can never move a customer's plan,
 * period or access. Money is integer minor units, and the currency is copied
 * from the subscription rather than supplied — an operator must not be able to
 * book a credit in a currency the row does not use.
 */

/** The ledger row as the admin surface serves it. */
const ledgerRowSchema = z.object({
  id: z.string(),
  tenantId: z.string(),
  subscriptionId: z.string(),
  kind: z.string(),
  status: z.string(),
  amountMinor: z.number(),
  currency: z.string(),
  occurredAt: z.string(),
  createdAt: z.string(),
});

/** The credit body; `reason` stays optional so §9.1's gate answers `reason_required`. */
const creditBodySchema = z.object({
  reason: z.string().optional(),
  amountMinor: z.number().int(),
  kind: z.enum(["credit", "adjustment"]).optional(),
});

export const POST = defineAdminMutation({
  route: "/api/v1/admin/subscriptions/:subscriptionId/credit",
  section: "§9.7",
  action: "admin.subscription.credited",
  reason: "required",
  body: creditBodySchema,
  response: ledgerRowSchema,
  mutate: async ({ session, body, request }) => {
    const db = getDb();
    const subscriptionId = pathObjectId(request, 1);

    const subscription = (await platformRepo(db)
      .collection(COLLECTIONS.subscriptions)
      .findOne({ _id: subscriptionId }, { session })) as Document | null;
    if (subscription === null) {
      throw appError("not_found");
    }

    const now = systemClock.now();
    const _id = new ObjectId();
    const row = {
      _id,
      tenantId: String(subscription.tenantId),
      subscriptionId,
      kind: body.kind ?? "credit",
      // A manual credit is money that has already moved, not an intent.
      status: "succeeded",
      amountMinor: body.amountMinor,
      currency: String(subscription.currency),
      failure: null,
      idempotencyKey: `credit:${_id.toHexString()}`,
      externalRefs: [],
      occurredAt: now,
      settledAt: now,
      rawPayloadRef: null,
      createdAt: now,
    };
    await platformRepo(db).collection(COLLECTIONS.billingTransactions).insertOne(row, { session });

    return {
      body: {
        id: _id.toHexString(),
        tenantId: row.tenantId,
        subscriptionId: subscriptionId.toHexString(),
        kind: row.kind,
        status: row.status,
        amountMinor: row.amountMinor,
        currency: row.currency,
        occurredAt: now.toISOString(),
        createdAt: now.toISOString(),
      },
      target: { kind: "subscription", id: subscriptionId.toHexString() },
      after: {
        billingTransactionId: _id.toHexString(),
        kind: row.kind,
        amountMinor: row.amountMinor,
        currency: row.currency,
      },
      status: 201,
    };
  },
});
