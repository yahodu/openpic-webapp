import { describe, expect, it } from "vitest";

import {
  mergePlatformSettingsPatch,
  platformSettingsETag,
} from "@/server/admin/platform-settings-patch";
import { ifMatchSatisfied } from "@/server/http/etag";
import { platformSettingsSchema } from "@/server/settings/platform-settings";

import { makePlatformSettingsDocument } from "../factories/domain-event";

/**
 * Unit contract — the `platformSettings` write path (OP-151 U1/U2, contract
 * §9.10, schema §20.4; ADR-1021).
 *
 * §9.10 exposes one document to an operator and states one rule that makes it
 * safe: **"Validation guards: `gracePeriodDays` 1–60; `reminderDays` strictly
 * increasing and all `< gracePeriodDays`; `leaseMinutes` 1–60;
 * `pollIntervalSeconds` 10–300. `422 setting_out_of_range` otherwise."** A
 * field-by-field check of a patch cannot honour that sentence, because the
 * illegal state is a *combination*: `gracePeriodDays: 10` is legal alone,
 * `reminderDays: [1, 5, 7, 11, 13]` is legal alone, and together they schedule
 * a reminder on day 11 of a 10-day grace window. The patch must therefore be
 * deep-merged into the stored document first and the **whole** document
 * validated afterwards (U1).
 *
 * ## Contract expected of the implementation
 *
 * ```ts
 * // @/server/admin/platform-settings-patch
 * type PlatformSettingsPatchOutcome =
 *   | { ok: true; values: PlatformSettingsValues }
 *   | { ok: false; error: PlatformSettingsPatchError };
 *
 * type PlatformSettingsPatchError =
 *   | { code: "setting_out_of_range"; details: SettingOutOfRange | ReminderDaysViolation }
 *   | { code: "validation_failed"; details: { fields: { path: string; code: string; message: string }[] } };
 *
 * mergePlatformSettingsPatch(current: PlatformSettings, patch: unknown): PlatformSettingsPatchOutcome;
 * platformSettingsETag(updatedAt: string | Date): string;
 * ```
 *
 * `SettingOutOfRange` is `{ key, min, max }` — Appendix A.2's documented
 * `details` for `422 setting_out_of_range` — and `ReminderDaysViolation` is the
 * shipped `{ key: "dunning.reminderDays", index, day, problem }` from
 * `@/server/settings/platform-settings`, so a schedule refusal reuses the
 * module's own vocabulary instead of inventing a second one.
 *
 * `values` is the document **without** its identity and audit stamps: the route
 * stamps `updatedAt`/`updatedByUserId` itself, and the ETag is derived from
 * `updatedAt` (U2), so a patch that could set either would defeat the
 * optimistic-concurrency guard.
 */

/** The stored document every case starts from — the documented defaults. */
const CURRENT = platformSettingsSchema.parse(makePlatformSettingsDocument());

describe("U1: a patch is deep-merged into the stored document, then the whole document is validated", () => {
  it("U1: keeps every sibling field of a patched section and every untouched section", () => {
    const result = mergePlatformSettingsPatch(CURRENT, {
      dunning: { gracePeriodDays: 20 },
      notifications: { pollIntervalSeconds: 45 },
    });

    expect(result).toMatchObject({
      ok: true,
      values: {
        dunning: {
          gracePeriodDays: 20,
          // An absent field is left as stored, not reset to a default.
          reminderDays: CURRENT.dunning.reminderDays,
          maxChargeRetries: CURRENT.dunning.maxChargeRetries,
        },
        notifications: {
          pollIntervalSeconds: 45,
          digestQuietMinutes: CURRENT.notifications.digestQuietMinutes,
          digestHardFlushHours: CURRENT.notifications.digestHardFlushHours,
          maxDigestEmailsPerDay: CURRENT.notifications.maxDigestEmailsPerDay,
        },
        retention: CURRENT.retention,
        face: CURRENT.face,
        pipeline: CURRENT.pipeline,
        upload: CURRENT.upload,
        account: CURRENT.account,
        legal: CURRENT.legal,
      },
    });
  });

  it("U1: merges a nested object rather than replacing it", () => {
    const result = mergePlatformSettingsPatch(CURRENT, { compliance: { slaDays: { gdpr: 45 } } });

    expect(result).toMatchObject({
      ok: true,
      values: { compliance: { slaDays: { gdpr: 45, dpdpa: CURRENT.compliance.slaDays.dpdpa } } },
    });
  });

  it("U1: replaces an array wholesale rather than merging it element-wise", () => {
    const result = mergePlatformSettingsPatch(CURRENT, {
      dunning: { reminderDays: [1, 9] },
      upload: { supportedMimeTypes: ["image/png"] },
    });

    expect(result).toMatchObject({
      ok: true,
      values: { dunning: { reminderDays: [1, 9] }, upload: { supportedMimeTypes: ["image/png"] } },
    });
  });

  it("U1: does not mutate the document it was handed", () => {
    const snapshot = structuredClone(CURRENT);

    mergePlatformSettingsPatch(CURRENT, {
      dunning: { gracePeriodDays: 20, reminderDays: [1, 5, 9] },
      compliance: { slaDays: { gdpr: 45 } },
    });

    expect(CURRENT).toEqual(snapshot);
  });

  it("U1: rejects a combined state that breaks the grace/reminder rule although each field is valid alone", () => {
    // `gracePeriodDays: 10` is inside 1–60 on its own, and the stored schedule is
    // a legal strictly-increasing list on its own; together day 11 lands after
    // the grace window closed.
    const result = mergePlatformSettingsPatch(CURRENT, { dunning: { gracePeriodDays: 10 } });

    expect(result).toMatchObject({
      ok: false,
      error: {
        code: "setting_out_of_range",
        details: { key: "dunning.reminderDays", index: 3, day: 11, problem: "not_before_grace" },
      },
    });
  });

  it("U1: rejects a schedule day that does not strictly increase", () => {
    const result = mergePlatformSettingsPatch(CURRENT, { dunning: { reminderDays: [1, 5, 5] } });

    expect(result).toMatchObject({
      ok: false,
      error: {
        code: "setting_out_of_range",
        details: {
          key: "dunning.reminderDays",
          index: 2,
          day: 5,
          problem: "not_strictly_increasing",
        },
      },
    });
  });

  it.each([
    {
      label: "gracePeriodDays above its ceiling",
      patch: { dunning: { gracePeriodDays: 70 } },
      key: "dunning.gracePeriodDays",
      min: 1,
      max: 60,
    },
    {
      label: "gracePeriodDays below its floor",
      patch: { dunning: { gracePeriodDays: 0 } },
      key: "dunning.gracePeriodDays",
      min: 1,
      max: 60,
    },
    {
      label: "leaseMinutes above its ceiling",
      patch: { pipeline: { leaseMinutes: 61 } },
      key: "pipeline.leaseMinutes",
      min: 1,
      max: 60,
    },
    {
      label: "pollIntervalSeconds below its floor",
      patch: { notifications: { pollIntervalSeconds: 9 } },
      key: "notifications.pollIntervalSeconds",
      min: 10,
      max: 300,
    },
  ])(
    "U1: reports a bounded scalar with the documented { key, min, max } — $label",
    ({ patch, key, min, max }) => {
      const result = mergePlatformSettingsPatch(CURRENT, patch);

      expect(result).toMatchObject({
        ok: false,
        error: { code: "setting_out_of_range", details: { key, min, max } },
      });
    }
  );

  it.each([
    { label: "_id", patch: { _id: "another-document" }, path: "_id" },
    { label: "updatedAt", patch: { updatedAt: "2030-01-01T00:00:00.000Z" }, path: "updatedAt" },
    {
      label: "updatedByUserId",
      patch: { updatedByUserId: "someone-else" },
      path: "updatedByUserId",
    },
  ])(
    "U1: refuses a patch that tries to set the audit stamp the route owns — $label",
    ({ patch, path }) => {
      const result = mergePlatformSettingsPatch(CURRENT, patch);

      expect(result).toMatchObject({
        ok: false,
        error: {
          code: "validation_failed",
          details: { fields: [expect.objectContaining({ path })] },
        },
      });
    }
  );

  it("U1: refuses an unknown key instead of silently dropping it", () => {
    // A typo that is only stripped would answer 200 having changed nothing.
    const result = mergePlatformSettingsPatch(CURRENT, {
      dunning: { gracePeriodDays: 20, maxChargeRetrys: 5 },
    });

    expect(result).toMatchObject({
      ok: false,
      error: {
        code: "validation_failed",
        details: { fields: [expect.objectContaining({ path: "dunning.maxChargeRetrys" })] },
      },
    });
  });

  it.each([
    { label: "null", patch: null },
    { label: "a string", patch: "dunning.gracePeriodDays" },
    { label: "a number", patch: 7 },
    { label: "an array", patch: [{ gracePeriodDays: 20 }] },
  ])("U1: refuses a patch that is not an object — $label", ({ patch }) => {
    const result = mergePlatformSettingsPatch(CURRENT, patch);

    expect(result).toMatchObject({ ok: false, error: { code: "validation_failed" } });
  });
});

describe("U2: the ETag is derived from the document's updatedAt", () => {
  /** The instant these cases use as a document's `updatedAt`. */
  const UPDATED_AT = "2026-02-01T00:00:00.000Z";

  it("U2: formats a strong tag carrying the instant in epoch milliseconds", () => {
    expect(platformSettingsETag(UPDATED_AT)).toBe(`"${String(Date.parse(UPDATED_AT))}"`);
  });

  it("U2: answers the same tag for the ISO string and the Date of one instant", () => {
    expect(platformSettingsETag(new Date(UPDATED_AT))).toBe(platformSettingsETag(UPDATED_AT));
  });

  it("U2: gives two different instants two different tags", () => {
    expect(platformSettingsETag("2026-02-01T00:00:00.000Z")).not.toBe(
      platformSettingsETag("2026-02-01T00:00:00.001Z")
    );
  });

  it("U2: satisfies an If-Match carrying that exact tag and refuses a stale one", () => {
    const current = platformSettingsETag(UPDATED_AT);
    const request = (ifMatch: string): Request =>
      new Request("https://openpic.test/api/v1/admin/settings", {
        method: "PATCH",
        headers: { "if-match": ifMatch },
      });

    expect(ifMatchSatisfied(request(current), current)).toBe(true);
    expect(
      ifMatchSatisfied(request(platformSettingsETag("2026-01-31T23:59:59.999Z")), current)
    ).toBe(false);
  });
});

describe("U3: the settings document carries no secret", () => {
  /** A key name that would make the document a place secrets leak from. */
  const SECRET_SHAPED =
    /(secret|password|passwd|api[_-]?key|private[_-]?key|access[_-]?token|credential)/i;

  /** Every dotted path of a nested plain object. */
  function keyPaths(value: unknown, prefix = ""): string[] {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return [];
    }
    return Object.entries(value).flatMap(([key, nested]) => [
      prefix === "" ? key : `${prefix}.${key}`,
      ...keyPaths(nested, prefix === "" ? key : `${prefix}.${key}`),
    ]);
  }

  it("U3: the documented defaults carry no secret-shaped key", () => {
    expect(keyPaths(CURRENT).filter((path) => SECRET_SHAPED.test(path))).toEqual([]);
  });
});
