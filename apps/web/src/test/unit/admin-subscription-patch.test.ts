import { describe, expect, it } from "vitest";

import { subscriptionPatchUpdate } from "@/server/admin/subscription-patch";

/**
 * U1 — the strict subscription-patch validator (OP-149 §3, contract §9.7,
 * schema §14.3; invariant C6).
 *
 * Contract §9.7 restricts `PATCH /admin/subscriptions/{id}` to **six** fields —
 * `status`, `activePlanKey`, `currentPeriodEnd`, `gracePeriodEndsAt`,
 * `pendingDueMinor` and `scheduledChange` — and states the restriction twice:
 * *"Restricted to status, activePlanKey, currentPeriodEnd, gracePeriodEndsAt,
 * pendingDueMinor, scheduledChange. Requires reason. **Any attempt to touch an
 * event/media field → `422 forbidden_field`.** This is invariant C6 expressed as
 * a request validator."*
 *
 * C6 is the invariant the whole billing domain is built on (schema §14.3): *"Never
 * delete user content for non-payment."* Nothing in billing holds a reference
 * into `events`, `eventImages`, `mediaAssets`, `imageFaces`, `faceMatches` or
 * `selfies`, so no billing bug **can** reach user content — and the admin
 * subscription PATCH is the one route where a human could try to make it.
 *
 * That makes this validator the safety story: a validator that *silently
 * dropped* `eventId` would answer `200` to a request that asked to move a
 * subscription onto an event and changed nothing — the operator believes it
 * worked, and the next reader of the code has no reason to look again. So the
 * refusal is the behaviour under test, one row per field a human might try.
 *
 * ## Contract expected of the implementation
 *
 * `@/server/admin/subscription-patch` exports one pure function.
 *
 * ### `subscriptionPatchUpdate(body)`
 *
 * Takes the parsed PATCH body (`Readonly<Record<string, unknown>>`) and answers
 * one of:
 *
 *   - `{ ok: true, update }` — the writable subset, carrying **only** the fields
 *     the caller supplied (`status`, `activePlanKey`, `currentPeriodEnd`,
 *     `gracePeriodEndsAt`, `pendingDueMinor`, `scheduledChange`). `reason` is the
 *     admin mutation's own field (contract §9.1) and is accepted but never
 *     echoed into `update`;
 *   - `{ ok: false, code: "forbidden_field", fields }` — whenever a **content or
 *     identity** field is present **at all**, even when it repeats the stored
 *     value: the rule is about the field, not a diff against storage. `fields`
 *     names every offending key in ascending order;
 *   - `{ ok: false, code: "validation_failed", fields }` — for any other key the
 *     whitelist does not carry, a writable field of the wrong shape
 *     (`status` outside the §14.3 enum, a non-integer `pendingDueMinor`, an
 *     ISO **string** instead of a `Date` for a timestamp), or a body with no
 *     writable field at all (an empty `fields` array).
 *
 * Precedence: `forbidden_field` outranks `validation_failed`, so a body that
 * carries `eventId` **and** an unknown key answers `forbidden_field` — the
 * reason the operator needs to read.
 *
 * ## Assumption recorded in the ADR
 *
 * `scheduledChange` is validated as `null` or a **plain object** only. Schema
 * §14.3 documents `{toPlanKey, effectiveAt, reason}` but §9.7 gives the admin no
 * way to name a different `reason` than `self_downgrade`, so pinning the
 * sub-shape here would invent a contract the operator route does not need; the
 * route's own Zod schema owns it.
 */

/** The fields a billing operator must never be able to write (C6, §9.7). */
const FORBIDDEN_FIELDS: readonly string[] = [
  // Event and media content — the invariant C6 class.
  "eventId",
  "eventIds",
  "eventImages",
  "imageId",
  "imageIds",
  "mediaAssetId",
  "mediaAssets",
  "assetKey",
  "storageKey",
  "refCount",
  // Biometric content — the §0.15 never-return class, and worse to write.
  "faceVector",
  "faceVectors",
  "selfieId",
  "selfies",
  "faceMatches",
  "matchCount",
  // Billing identity: a manual row's own identity is minted, not patched.
  "tenantId",
  "_id",
  "id",
  "externalRefs",
  "subscribedPlanKey",
  "subscribedPlanVersion",
  "paymentMethodKind",
  "createdAt",
];

describe("subscriptionPatchUpdate — the field the operator must never reach", () => {
  it.each(FORBIDDEN_FIELDS)(
    "U1: a body carrying %s is refused as forbidden_field and names it",
    (field) => {
      // Arrange — a body that also carries one legal edit, so a validator that
      // refused the whole body for the wrong reason cannot pass this case.
      const body: Record<string, unknown> = { status: "past_due", [field]: "value" };

      // Act
      const result = subscriptionPatchUpdate(body);

      // Assert — the field is named, in the sorted single-element list.
      expect(result).toEqual({ ok: false, code: "forbidden_field", fields: [field] });
    }
  );

  it("U1: a body with several forbidden fields names all of them in ascending order", () => {
    // Arrange
    const body: Record<string, unknown> = {
      status: "past_due",
      imageId: "img_1",
      eventId: "evt_1",
      faceVector: [0.1, 0.2],
    };

    // Act
    const result = subscriptionPatchUpdate(body);

    // Assert
    expect(result).toEqual({
      ok: false,
      code: "forbidden_field",
      fields: ["eventId", "faceVector", "imageId"],
    });
  });

  it("U1: forbidden_field outranks an unknown key and a wrong-typed writable field", () => {
    // Arrange — three offences at once; the operator must read the C6 one.
    const body: Record<string, unknown> = {
      eventId: "evt_1",
      notes: "move this to the gala",
      pendingDueMinor: 12.5,
    };

    // Act
    const result = subscriptionPatchUpdate(body);

    // Assert
    expect(result).toEqual({ ok: false, code: "forbidden_field", fields: ["eventId"] });
  });
});

describe("subscriptionPatchUpdate — the six fields §9.7 makes writable", () => {
  const PERIOD_END = new Date("2027-01-01T00:00:00.000Z");
  const GRACE_ENDS = new Date("2027-01-15T00:00:00.000Z");
  const EFFECTIVE_AT = new Date("2027-02-01T00:00:00.000Z");

  it.each([
    ["status", "past_due"],
    ["activePlanKey", "free"],
    ["currentPeriodEnd", PERIOD_END],
    ["gracePeriodEndsAt", GRACE_ENDS],
    ["pendingDueMinor", 49900],
    ["scheduledChange", { toPlanKey: "starter", effectiveAt: EFFECTIVE_AT }],
  ] as const)("U1: %s alone is accepted and carried through unchanged", (field, value) => {
    // Act
    const result = subscriptionPatchUpdate({ [field]: value });

    // Assert — exactly one key, exactly the supplied value.
    expect(result).toEqual({ ok: true, update: { [field]: value } });
  });

  it("U1: a body with all six writable fields carries them and never echoes reason", () => {
    // Arrange
    const body: Record<string, unknown> = {
      status: "active",
      activePlanKey: "enterprise",
      currentPeriodEnd: PERIOD_END,
      gracePeriodEndsAt: null,
      pendingDueMinor: 0,
      scheduledChange: null,
      reason: "Enterprise renewal signed offline",
    };

    // Act
    const result = subscriptionPatchUpdate(body);

    // Assert — `reason` belongs to the admin mutation (§9.1), not to the patch.
    expect(result).toEqual({
      ok: true,
      update: {
        status: "active",
        activePlanKey: "enterprise",
        currentPeriodEnd: PERIOD_END,
        gracePeriodEndsAt: null,
        pendingDueMinor: 0,
        scheduledChange: null,
      },
    });
  });
});

describe("subscriptionPatchUpdate — a wrong shape is refused, never dropped", () => {
  it("U1: an unknown key is refused as validation_failed and named", () => {
    // Act
    const result = subscriptionPatchUpdate({ status: "active", notes: "vip deal" });

    // Assert
    expect(result).toEqual({ ok: false, code: "validation_failed", fields: ["notes"] });
  });

  it("U1: a status outside the §14.3 enum is refused", () => {
    // Act
    const result = subscriptionPatchUpdate({ status: "paused" });

    // Assert
    expect(result).toEqual({ ok: false, code: "validation_failed", fields: ["status"] });
  });

  it.each([12.5, 499.99, -0.5])(
    "U1: a non-integer pendingDueMinor (%s) is refused — money is integer minor units",
    (amount) => {
      // Act
      const result = subscriptionPatchUpdate({ pendingDueMinor: amount });

      // Assert
      expect(result).toEqual({
        ok: false,
        code: "validation_failed",
        fields: ["pendingDueMinor"],
      });
    }
  );

  it("U1: an ISO string where a Date is required is refused", () => {
    // Arrange — the route's body schema owns the ISO coercion, not this function.
    const body: Record<string, unknown> = { currentPeriodEnd: "2027-01-01T00:00:00.000Z" };

    // Act
    const result = subscriptionPatchUpdate(body);

    // Assert
    expect(result).toEqual({
      ok: false,
      code: "validation_failed",
      fields: ["currentPeriodEnd"],
    });
  });

  it("U1: a scheduledChange that is not null or an object is refused", () => {
    // Act
    const result = subscriptionPatchUpdate({ scheduledChange: "starter in February" });

    // Assert
    expect(result).toEqual({
      ok: false,
      code: "validation_failed",
      fields: ["scheduledChange"],
    });
  });

  it("U1: a body with reason and no writable field is refused with an empty field list", () => {
    // Act
    const result = subscriptionPatchUpdate({ reason: "support ticket OP-149" });

    // Assert
    expect(result).toEqual({ ok: false, code: "validation_failed", fields: [] });
  });

  it("U1: several wrong-typed fields are all named, ascending", () => {
    // Act
    const result = subscriptionPatchUpdate({
      status: "bogus",
      activePlanKey: 42,
      pendingDueMinor: 1.5,
    });

    // Assert
    expect(result).toEqual({
      ok: false,
      code: "validation_failed",
      fields: ["activePlanKey", "pendingDueMinor", "status"],
    });
  });
});
