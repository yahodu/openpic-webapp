import { dateKeySchema, type FieldError } from "@openpic/contracts";
import { z } from "zod";

import { defineAdminMutation } from "@/server/admin/define-admin-mutation";
import { appError } from "@/server/http/errors";
import { analyticsRollupJob } from "@/server/jobs/analytics-rollup";
import { cronResultSchema } from "@/server/jobs/cron-job";
import { getLogger } from "@/server/logging";
import { systemClock } from "@/server/runtime/clock";

/**
 * `POST /api/v1/admin/analytics/rollup?date=YYYY-MM-DD` — run the platform
 * rollup for one day (OP-152 §4, contract §9.11, §10.2; ADR-1023 §D10).
 *
 * The operator's one way to refresh the dashboard from the deployed surface: the
 * cron route is guarded by `CRON_SECRET`, which the e2e launcher keeps out of a
 * spec's reach, so an admin needs a caller it can use. It runs the shipped
 * `analyticsRollupJob` unchanged and answers its §10.2 `CronResult`, and it is an
 * audited mutation: §9.1's `reason` is required and one
 * `admin.analytics.rolled_up` row records the day and the counts.
 *
 * `?date=` is validated before the job runs, so an invalid day writes nothing.
 */

/** The `details.fields` entry for a `?date=` that is not a calendar day key. */
const DATE_FIELD: FieldError = {
  path: "date",
  code: "invalid",
  message: "Must be a calendar date in YYYY-MM-DD form.",
};

/** The body: §9.1's `reason`, validated by the wrapper. */
const rollupBodySchema = z.object({ reason: z.string().optional() });

export const POST = defineAdminMutation({
  route: "/api/v1/admin/analytics/rollup",
  section: "§9.11",
  action: "admin.analytics.rolled_up",
  reason: "required",
  body: rollupBodySchema,
  response: cronResultSchema,
  // The rollup is pipeline work run on one day, so the audit target is the job.
  target: () => ({ kind: "pipeline", id: "analytics-rollup" }),
  mutate: async ({ request }) => {
    const date = new URL(request.url).searchParams.get("date");
    if (date !== null && !dateKeySchema.safeParse(date).success) {
      throw appError("validation_failed", { details: { fields: [DATE_FIELD] } });
    }

    // The job writes `analyticsDaily` outside this transaction (it is idempotent
    // by construction), so a failed audit write leaves a complete rollup behind
    // rather than a half-written one.
    const result = await analyticsRollupJob.run({
      clock: systemClock,
      logger: getLogger(),
      ...(date === null ? {} : { date }),
    });

    return {
      body: result,
      after: {
        dateKey: result.details?.dateKey ?? null,
        scanned: result.scanned,
        affected: result.affected,
      },
    };
  },
});
