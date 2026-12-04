import { ObjectId, type Document } from "mongodb";
import { describe, expect, it } from "vitest";

import { buildDispatchFilter, DISPATCH_FILTER_FIELDS } from "@/server/admin/dispatch-forensics";

/**
 * U2 — the admin dispatch filter builder emits only the ledger's filterable
 * fields (OP-147 §1, contract §9.5, schema §19.5).
 *
 * `GET /admin/notification-dispatches` is the support console's only read of the
 * ledger, and the ledger is the largest collection in the platform (one row per
 * recipient per channel). The filter the route builds is therefore a
 * **capacity** contract, not a convenience: §19.5 backs only a few of these keys
 * with an index, and a query that names none of the usable leads is a collection
 * scan over the whole ledger.
 *
 * ## The lead bound (ADR-1011 §D1)
 *
 * A forensics query leads with `userId`, `typeKey` or `skipReason`. `channel` is
 * usable only with `typeKey`. `status`, `eventId` and the `queuedAt` window
 * narrow an already-led read and are never a lead. A query with none of the
 * three leads is a collection scan and is not a supported capacity path.
 *
 * ## Contract expected of the implementation
 *
 * `@/server/admin/dispatch-forensics` exports:
 *
 * ```ts
 * const DISPATCH_FILTER_FIELDS: readonly string[];
 * function buildDispatchFilter(params: URLSearchParams): Document;
 * ```
 *
 * `DISPATCH_FILTER_FIELDS` is the seven **filterable** fields — `userId`,
 * `typeKey`, `channel`, `status`, `skipReason`, `eventId`, `queuedAt` — and not
 * an index key set: the list says what a caller may filter on, while the lead
 * bound above says what the planner can serve. `buildDispatchFilter` may emit
 * **no other key**. `userId` and `eventId` are ObjectIds (a 24-hex query value
 * is parsed; anything else is `422 validation_failed` with
 * `details.fields: [<name>]`), `from`/`to` become a `queuedAt` `$gte`/`$lte`
 * range, and `status`/`skipReason` are the closed enums of §9.5. A blank value
 * and an unknown parameter are ignored rather than carried into the filter.
 *
 * The integration half — that Mongo actually *chooses* those indexes — is
 * `admin-dispatch-index-usage.test.ts`; this file pins what the builder emits.
 */

/**
 * The seven closed statuses of contract §9.5, `deferred` included.
 *
 * `deferred` is the seventh member and the one the ledger writes on the
 * quiet-hours path (`fan-out.ts`), so a "closed set" of six is factually false:
 * a builder that refuses it cannot answer `status=deferred`, and the list
 * endpoint already returns such a row (ADR-1012).
 */
const STATUS_VALUES = [
  "queued",
  "sent",
  "delivered",
  "failed",
  "skipped",
  "bounced",
  "deferred",
] as const;

/**
 * Run the builder and read the refusal it threw.
 *
 * @param run - The call expected to refuse.
 * @returns The error `code` and the `details.fields` it named.
 * @throws When the call did **not** refuse — a builder that answers a filter for
 *   an unusable query is the defect these cases exist for.
 */
function refusalOf(run: () => Document): { code: string; fields: readonly string[] } {
  try {
    run();
  } catch (error) {
    const thrown = error as { code?: unknown; details?: { fields?: unknown } };
    const fields = thrown.details?.fields;
    return {
      code: String(thrown.code),
      fields: Array.isArray(fields) ? fields.map(String) : [],
    };
  }
  throw new Error("expected the dispatch filter builder to refuse this query");
}

describe("the admin dispatch filter builder (§9.5, schema §19.5)", () => {
  it("declares exactly the ledger's filterable field set", () => {
    expect([...DISPATCH_FILTER_FIELDS].sort()).toEqual([
      "channel",
      "eventId",
      "queuedAt",
      "skipReason",
      "status",
      "typeKey",
      "userId",
    ]);
  });

  it("parses userId into the ObjectId the {userId, queuedAt} index is keyed on", () => {
    const userId = new ObjectId();

    const filter = buildDispatchFilter(new URLSearchParams({ userId: userId.toHexString() }));

    expect(filter).toEqual({ userId });
  });

  it("carries typeKey, channel, status and skipReason as string equalities", () => {
    const filter = buildDispatchFilter(
      new URLSearchParams({
        typeKey: "collab.invite.sent",
        channel: "sms",
        status: "skipped",
        skipReason: "no_verified_contact",
      })
    );

    expect(filter).toEqual({
      typeKey: "collab.invite.sent",
      channel: "sms",
      status: "skipped",
      skipReason: "no_verified_contact",
    });
  });

  it("answers a skipReason-only query without implying a status", () => {
    const filter = buildDispatchFilter(new URLSearchParams({ skipReason: "quiet_hours_deferred" }));

    // No implied `status: "skipped"`: `quiet_hours_deferred` is one of the
    // §19.5 `skipReason` values and a deferral is stored `status: "deferred"`,
    // so a builder that added `status: "skipped"` would answer nothing for it
    // while looking like a successful empty result.
    expect(filter).toEqual({ skipReason: "quiet_hours_deferred" });
  });

  it("parses eventId into an ObjectId equality", () => {
    const eventId = new ObjectId();

    const filter = buildDispatchFilter(new URLSearchParams({ eventId: eventId.toHexString() }));

    expect(filter).toEqual({ eventId });
  });

  it("turns from and to into an inclusive queuedAt range", () => {
    const filter = buildDispatchFilter(
      new URLSearchParams({ from: "2026-11-01T00:00:00.000Z", to: "2026-12-01T00:00:00.000Z" })
    );

    expect(filter).toEqual({
      queuedAt: {
        $gte: new Date("2026-11-01T00:00:00.000Z"),
        $lte: new Date("2026-12-01T00:00:00.000Z"),
      },
    });
  });

  it("leaves the range open-ended when only from is supplied", () => {
    const filter = buildDispatchFilter(new URLSearchParams({ from: "2026-11-01T00:00:00.000Z" }));

    expect(filter).toEqual({ queuedAt: { $gte: new Date("2026-11-01T00:00:00.000Z") } });
  });

  it("ignores a blank value and an unknown parameter instead of filtering on an unindexed key", () => {
    const filter = buildDispatchFilter(
      new URLSearchParams({ userId: " ", q: "invite", page: "2" })
    );

    expect(filter).toEqual({});
  });

  it("emits no key outside the declared filterable field set for a filter naming every parameter", () => {
    const userId = new ObjectId();
    const eventId = new ObjectId();

    const filter = buildDispatchFilter(
      new URLSearchParams({
        userId: userId.toHexString(),
        typeKey: "collab.invite.sent",
        channel: "email",
        status: "failed",
        skipReason: "suppressed",
        eventId: eventId.toHexString(),
        from: "2026-11-01T00:00:00.000Z",
        to: "2026-12-01T00:00:00.000Z",
        q: "ignored",
      })
    );

    expect(Object.keys(filter).sort()).toEqual([
      "channel",
      "eventId",
      "queuedAt",
      "skipReason",
      "status",
      "typeKey",
      "userId",
    ]);
    expect(Object.keys(filter).filter((key) => !DISPATCH_FILTER_FIELDS.includes(key))).toEqual([]);
  });

  it("refuses a malformed userId with 422 validation_failed naming the field", () => {
    expect(
      refusalOf(() => buildDispatchFilter(new URLSearchParams({ userId: "not-an-id" })))
    ).toEqual({ code: "validation_failed", fields: ["userId"] });
  });

  it("refuses a malformed from instant with 422 validation_failed naming the field", () => {
    expect(
      refusalOf(() => buildDispatchFilter(new URLSearchParams({ from: "yesterday" })))
    ).toEqual({ code: "validation_failed", fields: ["from"] });
  });

  it("refuses a status outside the ledger's closed set", () => {
    expect(
      refusalOf(() => buildDispatchFilter(new URLSearchParams({ status: "delivered-ish" })))
    ).toEqual({ code: "validation_failed", fields: ["status"] });
  });

  it("accepts and emits every status the ledger stores, deferred included", () => {
    const filters = STATUS_VALUES.map((status) =>
      buildDispatchFilter(new URLSearchParams({ status }))
    );

    // Accept **and** emit: the builder answers one `status` equality per closed
    // value, so a member the set carries but the builder refuses (or drops)
    // fails here rather than at the caller's 422.
    expect(filters).toEqual(STATUS_VALUES.map((status) => ({ status })));
  });
});
