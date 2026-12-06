import type { Document } from "mongodb";
import { z } from "zod";

import { defineAdminMutation } from "@/server/admin/define-admin-mutation";
import { pathObjectId } from "@/server/admin/path-param";
import {
  DSR_STATUSES,
  validateStatusTransition,
  type DsrStatus,
} from "@/server/compliance/dsr-execution";
import { isoOf } from "@/server/compliance/serialize";
import { COLLECTIONS } from "@/server/db/collections";
import { getDb } from "@/server/db/mongo";
import { appError } from "@/server/http/errors";
import { platformRepo } from "@/server/repos";
import { systemClock } from "@/server/runtime/clock";

/**
 * `PATCH /api/v1/admin/data-requests/{id}` — the status ladder (OP-150 §2,
 * contract §9.8, schema §20.3; ADR-1019).
 *
 * `received -> verifying -> in_progress -> completed`, or `rejected` from any
 * open state with a non-blank `rejectionReason`. An illegal move is
 * `422 validation_failed` with `details.fields[0].code =
 * "invalid_status_transition"`; a `rejected` without a reason names
 * `details.fields[0].path = "rejectionReason"`. Nothing is written on either
 * refusal.
 */

/** The PATCH body; `status` is the only required field. */
const patchBodySchema = z.looseObject({
  status: z.enum(DSR_STATUSES),
  rejectionReason: z.string().optional(),
  reason: z.string().optional(),
});

/** The operator's view of one request. */
const requestRowSchema = z.object({
  id: z.string(),
  requestType: z.string(),
  regulation: z.string(),
  status: z.string(),
  slaDueAt: z.iso.datetime(),
  rejectionReason: z.string().nullable(),
});

export const PATCH = defineAdminMutation({
  route: "/api/v1/admin/data-requests/:id",
  section: "§9.8",
  action: "admin.data_request.status_changed",
  reason: "optional",
  body: patchBodySchema,
  response: requestRowSchema,
  mutate: async ({ session, body, request }) => {
    const db = getDb();
    const requestId = pathObjectId(request);
    const requests = platformRepo(db).collection(COLLECTIONS.dataSubjectRequests);

    const stored = (await requests.findOne({ _id: requestId }, { session })) as Document | null;
    if (stored === null) {
      throw appError("not_found");
    }

    const verdict = validateStatusTransition({
      from: String(stored.status) as DsrStatus,
      to: body.status,
      ...(body.rejectionReason === undefined ? {} : { rejectionReason: body.rejectionReason }),
    });
    if (!verdict.allowed) {
      throw verdict.reason === "rejection_reason_required"
        ? appError("validation_failed", {
            details: {
              fields: [
                {
                  path: "rejectionReason",
                  code: "rejection_reason_required",
                  message: "A rejected request must carry a rejectionReason.",
                },
              ],
            },
          })
        : appError("validation_failed", {
            details: {
              fields: [
                {
                  path: "status",
                  code: "invalid_status_transition",
                  message: `A request cannot move from ${String(stored.status)} to ${body.status}.`,
                },
              ],
            },
          });
    }

    const now = systemClock.now();
    const moved: Document = {
      status: body.status,
      updatedAt: now,
      ...(body.status === "rejected" ? { rejectionReason: body.rejectionReason ?? null } : {}),
    };
    const written = (await requests.findOneAndUpdate(
      { _id: requestId },
      { $set: moved },
      { returnDocument: "after", session }
    )) as Document | null;
    if (written === null) {
      throw appError("not_found");
    }

    return {
      body: {
        id: String(written._id),
        requestType: String(written.requestType),
        regulation: String(written.regulation),
        status: String(written.status),
        slaDueAt: isoOf(written.slaDueAt),
        rejectionReason:
          typeof written.rejectionReason === "string" ? written.rejectionReason : null,
      },
      target: { kind: "data_request", id: requestId.toHexString() },
      before: { status: stored.status },
      after: moved,
    };
  },
});
