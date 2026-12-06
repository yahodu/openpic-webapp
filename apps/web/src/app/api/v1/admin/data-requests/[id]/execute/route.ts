import type { Document } from "mongodb";
import { z } from "zod";

import { defineAdminMutation } from "@/server/admin/define-admin-mutation";
import { pathObjectId } from "@/server/admin/path-param";
import { executeDataRequest, type ExecutableDsrRequest } from "@/server/compliance/dsr-execution";
import { COLLECTIONS } from "@/server/db/collections";
import { getDb } from "@/server/db/mongo";
import { appError } from "@/server/http/errors";
import { platformRepo } from "@/server/repos";

/**
 * `POST /api/v1/admin/data-requests/{id}/execute` — the counted run (OP-150 §3,
 * contract §9.8/§8.1, schema §20.3; ADR-1019).
 *
 * `reason` is required (§9.1). The answer is `202` **after** the bounded plan has
 * run and each step has appended `{step, count, at}` to `executionLog` — a
 * deferred run would make the counts unobservable. A step whose marker already
 * exists is skipped, so a re-run resumes without double counting.
 */

/** One counted execution step, as the operator reads it back. */
const executedStepSchema = z.object({
  step: z.string(),
  count: z.number().int(),
  at: z.iso.datetime(),
});

/** The operator's view of the executed request. */
const executionResponseSchema = z.object({
  id: z.string(),
  status: z.string(),
  executionLog: z.array(executedStepSchema),
});

export const POST = defineAdminMutation({
  route: "/api/v1/admin/data-requests/:id/execute",
  section: "§9.8",
  action: "admin.data_request.executed",
  reason: "required",
  body: z.looseObject({ reason: z.string().optional() }),
  response: executionResponseSchema,
  mutate: async ({ session, request, actor }) => {
    const db = getDb();
    const requestId = pathObjectId(request, 1);
    const requests = platformRepo(db).collection(COLLECTIONS.dataSubjectRequests);

    const stored = (await requests.findOne({ _id: requestId }, { session })) as Document | null;
    if (stored === null) {
      throw appError("not_found");
    }

    const row: ExecutableDsrRequest = {
      _id: requestId,
      requestType: String(stored.requestType),
      subject: stored.subject as ExecutableDsrRequest["subject"],
      scope: stored.scope as ExecutableDsrRequest["scope"],
      executionLog: Array.isArray(stored.executionLog)
        ? (stored.executionLog as ExecutableDsrRequest["executionLog"])
        : [],
    };

    const result = await executeDataRequest({ db, session, request: row, actorId: actor });

    const log = [...(row.executionLog ?? []), ...result.steps].map((entry) => ({
      step: entry.step,
      count: entry.count,
      at: entry.at.toISOString(),
    }));

    return {
      body: { id: requestId.toHexString(), status: "completed", executionLog: log },
      target: { kind: "data_request", id: requestId.toHexString() },
      before: { status: stored.status },
      after: { status: "completed" },
      status: 202,
    };
  },
});
