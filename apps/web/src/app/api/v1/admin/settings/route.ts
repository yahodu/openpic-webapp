import { z } from "zod";

import { adminAuthStage, defineAdminMutation } from "@/server/admin/define-admin-mutation";
import {
  mergePlatformSettingsPatch,
  platformSettingsETag,
  platformSettingsValues,
  settingsChangeSnapshot,
} from "@/server/admin/platform-settings-patch";
import { getDb } from "@/server/db/mongo";
import { defineRoute } from "@/server/http/define-route";
import { appError } from "@/server/http/errors";
import { ifMatchSatisfied } from "@/server/http/etag";
import { platformRepo } from "@/server/repos";
import { systemClock } from "@/server/runtime/clock";
import {
  invalidatePlatformSettings,
  platformSettingsSchema,
  PLATFORM_SETTINGS_COLLECTION,
  PLATFORM_SETTINGS_SINGLETON_ID,
  seedPlatformSettings,
} from "@/server/settings/platform-settings";

/**
 * `GET`/`PATCH /api/v1/admin/settings` — the platform tunables (OP-151 §2/§3,
 * contract §9.10, schema §20.4; ADR-1021 §D3/§D5).
 *
 * The read serves the singleton with an `ETag` derived from its `updatedAt`, so
 * a client has a tag to present. It **seeds** the singleton create-only when it
 * is absent: §20.4's read path would otherwise fabricate an `updatedAt`, and a
 * tag read from a fabricated instant could never match on the patch.
 *
 * The write is one audited admin mutation: `reason` is required (§9.1), the
 * patch must present the current `If-Match` (§9.10), the patch is deep-merged
 * and the whole document validated (§9.10's combination guard), the accepted
 * document is stamped with `updatedByUserId` and a fresh `updatedAt`, and the
 * settings read cache is invalidated so the next read answers the new value.
 */

/** The §9.10 document as it goes on the wire: every value, no identity. */
const settingsDocumentSchema = platformSettingsSchema.omit({ _id: true });

/**
 * The PATCH body: every key stays loosely typed so the merge can refuse it by
 * name (an unknown key is a `422`, never a silent strip).
 */
const patchSettingsBodySchema = z.looseObject({});

export const GET = defineRoute({
  route: "/api/v1/admin/settings",
  response: settingsDocumentSchema,
  auth: adminAuthStage(),
  handler: async () => {
    const stored = await seedPlatformSettings({ db: getDb() });
    return {
      body: settingsDocumentSchema.parse(stored),
      headers: { etag: platformSettingsETag(stored.updatedAt) },
    };
  },
});

export const PATCH = defineAdminMutation({
  route: "/api/v1/admin/settings",
  section: "§9.10",
  action: "admin.settings.updated",
  reason: "required",
  body: patchSettingsBodySchema,
  response: settingsDocumentSchema,
  target: () => ({ kind: "pipeline", id: "settings" }),
  mutate: async ({ session, body, actor, request }) => {
    const collection = platformRepo(getDb()).collection(PLATFORM_SETTINGS_COLLECTION);
    const row = await collection.findOne({ _id: PLATFORM_SETTINGS_SINGLETON_ID }, { session });
    if (row === null) {
      throw appError("not_found");
    }
    const current = platformSettingsSchema.parse(row);

    const currentETag = platformSettingsETag(current.updatedAt);
    if (request.headers.get("if-match") === null) {
      throw appError("precondition_required", { details: { header: "If-Match" } });
    }
    if (!ifMatchSatisfied(request, currentETag)) {
      throw appError("etag_mismatch", { details: { currentETag } });
    }

    const patch: Record<string, unknown> = { ...(body as Record<string, unknown>) };
    delete patch.reason;

    const outcome = mergePlatformSettingsPatch(current, patch);
    if (!outcome.ok) {
      throw appError(outcome.error.code, { details: { ...outcome.error.details } });
    }

    // The conditional write on `updatedAt` admits exactly one of two racing
    // writers: a read-then-write would answer `200` twice.
    const updatedAt = systemClock.now().toISOString();
    const stored = await collection.findOneAndUpdate(
      { _id: PLATFORM_SETTINGS_SINGLETON_ID, updatedAt: current.updatedAt },
      { $set: { ...outcome.values, updatedAt, updatedByUserId: actor } },
      { returnDocument: "after", session }
    );
    if (stored === null) {
      const latest = (await collection.findOne(
        { _id: PLATFORM_SETTINGS_SINGLETON_ID },
        { session }
      )) as { updatedAt?: unknown } | null;
      throw appError("etag_mismatch", {
        details: {
          currentETag: platformSettingsETag(
            typeof latest?.updatedAt === "string" ? latest.updatedAt : current.updatedAt
          ),
        },
      });
    }

    invalidatePlatformSettings();

    const next = platformSettingsSchema.parse(stored);
    const snapshot = settingsChangeSnapshot(
      platformSettingsValues(current),
      platformSettingsValues(next)
    );

    return {
      body: settingsDocumentSchema.parse(next),
      before: snapshot.before,
      after: snapshot.after,
      headers: { etag: platformSettingsETag(next.updatedAt) },
    };
  },
});
