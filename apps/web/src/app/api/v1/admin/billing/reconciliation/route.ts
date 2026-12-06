import { z } from "zod";

import { reconciliationDiff } from "@/server/admin/billing-reconciliation";
import { adminAuthStage } from "@/server/admin/define-admin-mutation";
import { subscriptionRefOf } from "@/server/billing/jobs/billing-reconcile";
import { COLLECTIONS } from "@/server/db/collections";
import { getDb } from "@/server/db/mongo";
import { emitDomainEvent } from "@/server/domain/domain-events";
import { defineRoute } from "@/server/http/define-route";
import { appError } from "@/server/http/errors";
import type { FetchStatusResult } from "@/server/payments/payment-provider";
import { getPaymentProvider } from "@/server/payments/get-payment-provider";
import { platformRepo } from "@/server/repos";
import { systemClock } from "@/server/runtime/clock";

/**
 * `GET /api/v1/admin/billing/reconciliation` — our state against the provider's
 * (OP-149 §7, contract §9.7 / §10.2; schema §14.3, §20.2).
 *
 * Every subscription whose `updatedAt` falls inside the window is checked: one
 * `fetchStatus` per row that carries a provider ref, and nothing for a
 * manual/invoice row (counted in `skipped`, never handed to the provider). The
 * comparison is {@link reconciliationDiff}, so the escalation is **one**
 * `admin.billing.manual_review` per row whose `status` diverges — never per row
 * scanned, never per field, and never for a mandate-only drift or an
 * unreachable provider. That last rule is what keeps a provider outage from
 * paging the on-call operator about every subscription at once.
 */

/** The mismatched-row shape. */
const mismatchSchema = z.object({
  subscriptionId: z.string(),
  tenantId: z.string(),
  fields: z.array(z.enum(["status", "mandateStatus"])),
  ourStatus: z.string(),
  providerStatus: z.string(),
});

/** The reconciliation read's wire body. */
const reconciliationSchema = z.object({
  from: z.string(),
  to: z.string(),
  checked: z.number().int(),
  skipped: z.number().int(),
  mismatches: z.array(mismatchSchema),
  unavailable: z.array(z.object({ subscriptionId: z.string(), reason: z.string() })),
});

/** The one unavailable reason the contract pins. */
const PROVIDER_ERROR = "provider_error";

/** Parse an ISO-8601 query instant, or `null`. */
function instant(raw: string | null): Date | null {
  if (raw === null || raw === "") {
    return null;
  }
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export const GET = defineRoute({
  route: "/api/v1/admin/billing/reconciliation",
  response: reconciliationSchema,
  auth: adminAuthStage(),
  handler: async (ctx) => {
    const db = getDb();
    const params = new URL(ctx.request.url).searchParams;

    const from = instant(params.get("from"));
    const to = instant(params.get("to"));
    if (from === null || to === null) {
      throw appError("validation_failed", {
        details: {
          fields: [
            {
              path: from === null ? "from" : "to",
              code: "invalid_date",
              message: "Expected an ISO 8601 instant.",
            },
          ],
        },
      });
    }

    const rows = (await platformRepo(db)
      .collection(COLLECTIONS.subscriptions)
      // The window is on the stored `updatedAt`, inclusive at both ends.
      .find({ updatedAt: { $gte: from, $lte: to } })
      .sort({ _id: 1 })
      .toArray()) as readonly Record<string, unknown>[];

    const provider = getPaymentProvider();
    const mismatches: z.infer<typeof mismatchSchema>[] = [];
    const unavailable: z.infer<typeof reconciliationSchema>["unavailable"] = [];
    let checked = 0;
    let skipped = 0;

    for (const row of rows) {
      const subscriptionId = String(row._id);
      const ref = subscriptionRefOf(row.externalRefs);
      if (ref === null) {
        skipped += 1;
        continue;
      }
      checked += 1;

      let fetched: FetchStatusResult;
      try {
        fetched = await provider.fetchStatus(ref);
      } catch {
        // A failed fetch is a reported fact, never a 500 and never a page.
        unavailable.push({ subscriptionId, reason: PROVIDER_ERROR });
        continue;
      }

      const ours = {
        status: String(row.status),
        mandateStatus: typeof row.mandateStatus === "string" ? row.mandateStatus : null,
      };
      const diff = reconciliationDiff(ours, fetched);
      if (diff.fields.length === 0) {
        continue;
      }

      const tenantId = String(row.tenantId);
      mismatches.push({
        subscriptionId,
        tenantId,
        fields: [...diff.fields],
        ourStatus: ours.status,
        providerStatus: fetched.status,
      });
      if (diff.needsManualReview) {
        await emitDomainEvent(
          {
            eventKey: "admin.billing.manual_review",
            tenantId,
            actorRef: { kind: "system", id: "admin-reconciliation" },
            subjectRef: { kind: "subscription", id: subscriptionId },
            payload: { fromStatus: ours.status, toStatus: fetched.status },
          },
          { db, clock: systemClock }
        );
      }
    }

    return {
      body: {
        from: from.toISOString(),
        to: to.toISOString(),
        checked,
        skipped,
        mismatches,
        unavailable,
      },
    };
  },
});
