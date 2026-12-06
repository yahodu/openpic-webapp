import type { Document } from "mongodb";
import { z } from "zod";

import { defineAdminMutation } from "@/server/admin/define-admin-mutation";
import { pathObjectId } from "@/server/admin/path-param";
import { projectProviderWebhookEvent } from "@/server/billing/webhook-projection";
import { COLLECTIONS } from "@/server/db/collections";
import { getDb } from "@/server/db/mongo";
import { appError } from "@/server/http/errors";
import { platformRepo } from "@/server/repos";

/**
 * `POST /api/v1/admin/webhook-events/{id}/replay` — re-project one stored raw
 * payload (OP-149 §6, contract §9.7 / §10.1; schema §14.4 / §18.4).
 *
 * "Idempotent by construction" is the whole design: the replay delegates to the
 * shipped projection, whose ledger row carries a deterministic
 * `idempotencyKey` and whose subscription write is guarded on the provider-event
 * watermark. A second click therefore finds nothing to apply, so one payment can
 * never produce a second `charge` row — which is exactly the incident the
 * operator is trying to fix.
 */

/** What the replay answers: the row it re-ran and what the projection decided. */
const replayResultSchema = z.object({
  id: z.string(),
  processResult: z.enum(["applied", "ignored", "error"]).nullable(),
});

/** The replay body; `reason` stays optional so §9.1's gate answers `reason_required`. */
const replayBodySchema = z.looseObject({ reason: z.string().optional() });

export const POST = defineAdminMutation({
  route: "/api/v1/admin/webhook-events/:eventId/replay",
  section: "§9.7",
  action: "admin.webhook_event.replayed",
  reason: "required",
  body: replayBodySchema,
  response: replayResultSchema,
  mutate: async ({ session, request }) => {
    const db = getDb();
    const eventId = pathObjectId(request, 1);
    const inbox = platformRepo(db).collection(COLLECTIONS.providerWebhookEvents);

    const row = (await inbox.findOne({ _id: eventId }, { session })) as Document | null;
    if (row === null) {
      throw appError("not_found");
    }

    await projectProviderWebhookEvent(eventId, { db });

    // Re-read outside the transaction: the projection commits on its own
    // session, so a session-scoped read would still see the pre-replay row.
    const replayed = (await inbox.findOne({ _id: eventId })) as Document | null;
    const processResult =
      replayed !== null && typeof replayed.processResult === "string"
        ? (replayed.processResult as "applied" | "ignored" | "error")
        : null;

    return {
      body: { id: eventId.toHexString(), processResult },
      target: { kind: "webhook_event", id: eventId.toHexString() },
      after: { processResult },
    };
  },
});
