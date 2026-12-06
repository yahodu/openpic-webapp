import { ObjectId, type Document } from "mongodb";
import { z } from "zod";

import { adminAuthStage, defineAdminMutation } from "@/server/admin/define-admin-mutation";
import { projectSubscriptionRow, subscriptionRowSchema } from "@/server/admin/subscription-dto";
import { COLLECTIONS } from "@/server/db/collections";
import { getDb } from "@/server/db/mongo";
import { buildCursorPage, parsePageQuery } from "@/server/http/cursor";
import { defineRoute } from "@/server/http/define-route";
import { appError } from "@/server/http/errors";
import { planSchema } from "@/server/plans/plans";
import { platformRepo } from "@/server/repos";
import { systemClock } from "@/server/runtime/clock";

/**
 * `GET`/`POST /api/v1/admin/subscriptions` — the dunning cohort view and the
 * manual/Enterprise create (OP-149 §1/§2, contract §9.7, schema §14.3).
 *
 * The list is the operator's page of subscriptions, filtered by `status` by
 * `planKey` (the plan the workspace is on now) and by `graceEndingBefore` (the
 * rows whose grace ends inside the window). The create is the deal signed on
 * paper: `paymentMethodKind: "invoice" | "manual"`, **no** provider refs, and
 * the plan's own `version` snapshotted so the entitlement read model resolves
 * the limit the customer bought.
 */

/** The list envelope. */
const subscriptionPageSchema = z.object({
  data: z.array(subscriptionRowSchema),
  page: z.object({
    nextCursor: z.string().nullable(),
    hasMore: z.boolean(),
    limit: z.number().int().positive(),
  }),
});

/** The one id shape a tenant reference may take. */
const OBJECT_ID_HEX = /^[0-9a-f]{24}$/;

/** The manual/Enterprise create body; `externalRefs` stays loose so it is refused by name. */
const createSubscriptionBodySchema = z.looseObject({
  reason: z.string().optional(),
  tenantId: z.string().regex(OBJECT_ID_HEX),
  planKey: z.string().min(1),
  paymentMethodKind: z.enum(["invoice", "manual"]),
  currentPeriodStart: z.coerce.date(),
  currentPeriodEnd: z.coerce.date(),
});

/** The statuses that make a row live, and so hold the tenant's one slot (§14.3). */
const TERMINAL_STATUSES: readonly string[] = ["cancelled", "expired"];

export const GET = defineRoute({
  route: "/api/v1/admin/subscriptions",
  response: subscriptionPageSchema,
  auth: adminAuthStage(),
  handler: async (ctx) => {
    const params = new URL(ctx.request.url).searchParams;
    const { limit, cursor } = parsePageQuery(params);
    const and: Document[] = [];

    const status = params.get("status");
    if (status !== null && status !== "") {
      and.push({ status });
    }

    const planKey = params.get("planKey");
    if (planKey !== null && planKey !== "") {
      and.push({ activePlanKey: planKey });
    }

    const graceEndingBefore = params.get("graceEndingBefore");
    if (graceEndingBefore !== null && graceEndingBefore !== "") {
      const instant = new Date(graceEndingBefore);
      if (Number.isNaN(instant.getTime())) {
        throw appError("validation_failed", {
          details: {
            fields: [
              {
                path: "graceEndingBefore",
                code: "invalid_date",
                message: "Expected an ISO 8601 instant.",
              },
            ],
          },
        });
      }
      and.push({ gracePeriodEndsAt: { $lt: instant } });
    }

    if (cursor !== null) {
      if (!OBJECT_ID_HEX.test(cursor.i)) {
        throw appError("invalid_cursor");
      }
      and.push({ _id: { $gt: new ObjectId(cursor.i) } });
    }

    const rows = (await platformRepo(getDb())
      .collection(COLLECTIONS.subscriptions)
      .find(and.length === 0 ? {} : { $and: and })
      .sort({ _id: 1 })
      .limit(limit + 1)
      .toArray()) as readonly Record<string, unknown>[];

    const page = buildCursorPage(rows, limit, (row) => ({
      c: String(row._id),
      i: String(row._id),
    }));

    return {
      body: {
        data: page.items.map((row) => projectSubscriptionRow(row)),
        page: { nextCursor: page.nextCursor, hasMore: page.hasMore, limit },
      },
    };
  },
});

export const POST = defineAdminMutation({
  route: "/api/v1/admin/subscriptions",
  section: "§9.7",
  action: "admin.subscription.created",
  reason: "required",
  body: createSubscriptionBodySchema,
  response: subscriptionRowSchema,
  mutate: async ({ session, body, reason }) => {
    const db = getDb();

    // §9.7: a manual/Enterprise row has no vendor ref, and an operator-invented
    // one would make every later webhook match the wrong row.
    if (Object.hasOwn(body, "externalRefs")) {
      throw appError("forbidden_field", { details: { fields: ["externalRefs"] } });
    }

    const tenant = await platformRepo(db)
      .collection(COLLECTIONS.tenants)
      .findOne({ _id: new ObjectId(body.tenantId) }, { session });
    if (tenant === null) {
      throw appError("not_found");
    }

    // §9.3 grandfathering is about existing subscriptions, not new deals: a
    // retired tier is refused like an unknown one.
    const planRow = await platformRepo(db)
      .collection(COLLECTIONS.plans)
      .findOne({ key: body.planKey, active: true }, { session });
    const plan = planRow === null ? null : planSchema.parse(planRow);
    const price =
      plan === null ? undefined : (plan.prices.find((row) => row.active) ?? plan.prices[0]);
    if (plan === null || price === undefined) {
      throw appError("validation_failed", { details: { fields: ["planKey"] } });
    }

    // §14.3's partial unique index holds one live subscription per tenant; the
    // index is the authority, and the refusal names the row that holds it.
    const subscriptions = platformRepo(db).collection(COLLECTIONS.subscriptions);
    const live = (await subscriptions.findOne(
      { tenantId: body.tenantId, cancelledAt: null, status: { $nin: [...TERMINAL_STATUSES] } },
      { session }
    )) as Document | null;
    if (live !== null) {
      throw appError("subscription_already_active", {
        details: { subscriptionId: String(live._id) },
      });
    }

    const now = systemClock.now();
    const _id = new ObjectId();
    const row = {
      _id,
      tenantId: body.tenantId,
      subscribedPlanKey: plan.key,
      subscribedPlanVersion: plan.version,
      activePlanKey: plan.key,
      status: "active",
      priceKey: price.priceKey,
      currency: price.currency,
      paymentMethodKind: body.paymentMethodKind,
      mandateStatus: null,
      billingCycle: price.billingCycle,
      currentPeriodStart: body.currentPeriodStart,
      currentPeriodEnd: body.currentPeriodEnd,
      nextChargeAt: body.currentPeriodEnd,
      gracePeriodEndsAt: null,
      pendingDueMinor: 0,
      dunning: { attemptCount: 0, lastAttemptAt: null, remindersSent: [], nextReminderAt: null },
      cancelAt: null,
      cancelledAt: null,
      cancelReason: null,
      scheduledChange: null,
      previousSubscriptionId: null,
      statusHistory: [{ from: null, to: "active", at: now, reason, actor: "admin" }],
      externalRefs: [],
      checkout: null,
      createdAt: now,
      updatedAt: now,
    };
    await subscriptions.insertOne(row, { session });

    const served = projectSubscriptionRow(row);
    return {
      body: served,
      target: { kind: "subscription", id: _id.toHexString() },
      after: served as unknown as Record<string, unknown>,
      status: 201,
      headers: { location: `/api/v1/admin/subscriptions/${_id.toHexString()}` },
    };
  },
});
