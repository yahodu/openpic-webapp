import { auditExpireAt, type AuditActor, type AuditLogAction } from "@/server/audit/audit-log";
import type { AuditTargetKind } from "@/server/audit/audit-log";

/**
 * `auditLogs` fixtures (OP-151, schema §20.2, contract §9.9).
 *
 * The §9.9 reader is a **filter and a page** over rows the rest of the platform
 * already wrote (`writeAuditLog` in `@/server/audit/audit-log`). A spec therefore
 * seeds the stored shape directly instead of driving a mutation for every filter
 * arm: the row's identity, its `at`, its `tenantId` (absent on a platform-level
 * row) and its `expireAt` are the only facts the reader may act on.
 *
 * `expireAt` is derived through the shipped {@link auditExpireAt}, so a fixture
 * can never drift from the 400-day TTL the collection's TTL index reads
 * (schema §20.2 / §22).
 */

/** One stored `auditLogs` document, minus the `_id` MongoDB mints. */
export interface AuditLogRowFixture {
  /** Who acted (§D2/§D3): a user, an admin or a job. */
  readonly actor: AuditActor;
  /** The `admin.<domain>.<verb>` / `<domain>.<verb>` action (§20.2). */
  readonly action: AuditLogAction;
  /** The durable fact the mutation named. */
  readonly target: { readonly kind: AuditTargetKind; readonly id: string };
  /** The tenant the row belongs to; **absent** on a platform-level row. */
  readonly tenantId?: string;
  /** The redacted pre-image a reader compares against `after`. */
  readonly before: Readonly<Record<string, unknown>>;
  /** The redacted post-image. */
  readonly after: Readonly<Record<string, unknown>>;
  /** The operator's reason, present only when the transition carried one. */
  readonly reason?: string;
  /** The instant the row is stamped with — the reader's sort key. */
  readonly at: Date;
}

/** Overrides a caller may replace on the baseline row. */
export type AuditLogRowOverrides = Partial<Omit<AuditLogRowFixture, "at">> & {
  /** The instant the row is stamped with. Defaults to `2026-03-01T00:00:00.000Z`. */
  readonly at?: Date;
};

/** The baseline instant every fixture row is stamped with. */
const DEFAULT_AT = new Date("2026-03-01T00:00:00.000Z");

/** The admin id the baseline actor carries. */
const DEFAULT_ACTOR_ID = "0b6c1d2e3f40516273849506";

/**
 * Build one stored `auditLogs` document.
 *
 * @param overrides - Fields to replace on the baseline row.
 * @returns The document to insert, with `expireAt` already derived from `at`.
 */
export function makeAuditLogDocument(
  overrides: AuditLogRowOverrides = {}
): AuditLogRowFixture & { readonly expireAt: Date } {
  const { reason, tenantId, actor, target, action, before, after, at } = overrides;
  const row: AuditLogRowFixture = {
    actor: actor ?? {
      kind: "admin",
      id: DEFAULT_ACTOR_ID,
      ipHash: "f".repeat(64),
      uaHash: "e".repeat(64),
    },
    action: action ?? "admin.settings.updated",
    target: target ?? { kind: "plan", id: "starter" },
    before: before ?? { "dunning.gracePeriodDays": 14 },
    after: after ?? { "dunning.gracePeriodDays": 7 },
    at: at ?? DEFAULT_AT,
    ...(tenantId === undefined ? {} : { tenantId }),
    ...(reason === undefined ? {} : { reason }),
  };
  return { ...row, expireAt: auditExpireAt(row.at) };
}
