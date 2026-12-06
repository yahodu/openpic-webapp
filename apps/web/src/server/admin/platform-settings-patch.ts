import { z } from "zod";

import { strongETag } from "@/server/http/etag";
import {
  checkSettingBound,
  platformSettingsSchema,
  SETTING_BOUNDS,
  validateReminderDays,
  type PlatformSettings,
  type PlatformSettingsValues,
  type ReminderDaysViolation,
  type SettingOutOfRange,
} from "@/server/settings/platform-settings";

/**
 * The `platformSettings` write path (OP-151, contract §9.10, schema §20.4;
 * ADR-1021 §D1–§D3).
 *
 * §9.10's guard is a **combination** rule (`reminderDays` strictly increasing
 * and all `< gracePeriodDays`), so a patch is deep-merged into the stored
 * document and the whole document validated afterwards: `gracePeriodDays: 10`
 * is legal alone and the stored schedule is legal alone, and together they
 * schedule a reminder after the window closed.
 *
 * The document's identity and audit stamps are not patchable — `_id`,
 * `updatedAt` and `updatedByUserId` belong to the route, which stamps them.
 * An unknown key is refused rather than stripped, so a typo cannot answer `200`
 * having changed nothing.
 */

/** One refused field, in the §0.6 `details.fields` shape. */
export interface PlatformSettingsFieldError {
  /** The dotted path of the offending key. */
  readonly path: string;
  /** The raw Zod issue code. */
  readonly code: string;
  /** The human-readable issue message. */
  readonly message: string;
}

/** A refused patch. */
export type PlatformSettingsPatchError =
  | {
      readonly code: "setting_out_of_range";
      readonly details: SettingOutOfRange | ReminderDaysViolation;
    }
  | {
      readonly code: "validation_failed";
      readonly details: { readonly fields: readonly PlatformSettingsFieldError[] };
    };

/** The outcome of merging and validating one patch. */
export type PlatformSettingsPatchOutcome =
  | { readonly ok: true; readonly values: PlatformSettingsValues }
  | { readonly ok: false; readonly error: PlatformSettingsPatchError };

/** The top-level keys the route owns; a patch that names one is refused. */
const NON_PATCHABLE_KEYS: ReadonlySet<string> = new Set(["_id", "updatedAt", "updatedByUserId"]);

/** True for a value that is a plain object (not an array, not `null`). */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The `shape` of a Zod object schema, unwrapping any `.default(...)` wrapper. */
function shapeOf(schema: z.ZodType): Record<string, z.ZodType> | null {
  let node: z.ZodType = schema;
  while (node instanceof z.ZodDefault) {
    node = node.def.innerType as z.ZodType;
  }
  return node instanceof z.ZodObject ? node.shape : null;
}

/** Collect every patch key the settings schema does not declare, as a dotted path. */
function unknownKeyErrors(
  patch: Record<string, unknown>,
  shape: Record<string, z.ZodType>,
  prefix = ""
): PlatformSettingsFieldError[] {
  const errors: PlatformSettingsFieldError[] = [];

  for (const [key, value] of Object.entries(patch)) {
    const path = prefix === "" ? key : `${prefix}.${key}`;
    const node = shape[key];
    if (node === undefined) {
      errors.push({ path, code: "unrecognized_keys", message: "Unknown setting key." });
      continue;
    }
    const nested = shapeOf(node);
    if (nested !== null && isPlainObject(value)) {
      errors.push(...unknownKeyErrors(value, nested, path));
    }
  }

  return errors;
}

/** Deep-merge `patch` into `base`; a nested object merges, an array replaces. */
function deepMerge(
  base: Record<string, unknown>,
  patch: Record<string, unknown>
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    const current = merged[key];
    merged[key] =
      isPlainObject(value) && isPlainObject(current) ? deepMerge(current, value) : value;
  }
  return merged;
}

/** Read a dotted tunable out of a document. */
function valueAt(document: Record<string, unknown>, key: string): unknown {
  let node: unknown = document;
  for (const part of key.split(".")) {
    if (!isPlainObject(node)) {
      return undefined;
    }
    node = node[part];
  }
  return node;
}

/**
 * The first contract refusal a merged document breaks, if any.
 *
 * The bounded scalars are reported as Appendix A.2's `{ key, min, max }` and
 * the reminder schedule as the shipped `{ key, index, day, problem }`; every
 * other schema violation becomes `validation_failed`.
 */
function documentRefusal(merged: Record<string, unknown>): PlatformSettingsPatchError | null {
  for (const bound of SETTING_BOUNDS) {
    const value = valueAt(merged, bound.key);
    if (typeof value !== "number") {
      continue;
    }
    const violation = checkSettingBound(bound.key, value);
    if (violation !== null) {
      return { code: "setting_out_of_range", details: violation };
    }
  }

  const { dunning } = merged;
  if (isPlainObject(dunning) && Array.isArray(dunning.reminderDays)) {
    const days = dunning.reminderDays;
    const { gracePeriodDays } = dunning;
    if (days.every((day) => typeof day === "number") && typeof gracePeriodDays === "number") {
      const violation = validateReminderDays(days, gracePeriodDays)[0];
      if (violation !== undefined) {
        return { code: "setting_out_of_range", details: violation };
      }
    }
  }

  const parsed = platformSettingsSchema.safeParse(merged);
  if (!parsed.success) {
    return {
      code: "validation_failed",
      details: {
        fields: parsed.error.issues.map((issue) => ({
          path: issue.path.join("."),
          code: issue.code,
          message: issue.message,
        })),
      },
    };
  }

  return null;
}

/**
 * Merge a settings patch into the stored document and validate the result.
 *
 * @param current - The stored, validated settings document.
 * @param patch - The caller's partial patch (the `reason` key already removed).
 * @returns The merged values, or the refusal the route answers.
 */
export function mergePlatformSettingsPatch(
  current: PlatformSettings,
  patch: unknown
): PlatformSettingsPatchOutcome {
  if (!isPlainObject(patch)) {
    return {
      ok: false,
      error: {
        code: "validation_failed",
        details: {
          fields: [{ path: "", code: "invalid_type", message: "A patch must be an object." }],
        },
      },
    };
  }

  const nonPatchable = Object.keys(patch).filter((key) => NON_PATCHABLE_KEYS.has(key));
  if (nonPatchable.length > 0) {
    return {
      ok: false,
      error: {
        code: "validation_failed",
        details: {
          fields: nonPatchable.map((path) => ({
            path,
            code: "unrecognized_keys",
            message: "The route owns this key.",
          })),
        },
      },
    };
  }

  const unknown = unknownKeyErrors(patch, shapeOf(platformSettingsSchema) ?? {});
  if (unknown.length > 0) {
    return { ok: false, error: { code: "validation_failed", details: { fields: unknown } } };
  }

  const merged = deepMerge(current, patch);
  const refusal = documentRefusal(merged);
  if (refusal !== null) {
    return { ok: false, error: refusal };
  }

  return { ok: true, values: platformSettingsValues(platformSettingsSchema.parse(merged)) };
}

/**
 * The strong `ETag` of a settings document: its `updatedAt` in epoch
 * milliseconds (contract §0.10, ADR-1021 §D3).
 *
 * @param updatedAt - The document's last-write instant, as stored or as a `Date`.
 * @returns `"<epochMs>"`.
 */
export function platformSettingsETag(updatedAt: string | Date): string {
  return strongETag(updatedAt instanceof Date ? updatedAt.getTime() : Date.parse(updatedAt));
}

/**
 * The document body without its identity and audit stamps.
 *
 * @param document - A validated settings document.
 * @returns The values a reader serves and a patch compares against.
 */
export function platformSettingsValues(document: PlatformSettings): PlatformSettingsValues {
  const values: Record<string, unknown> = { ...document };
  delete values._id;
  delete values.updatedAt;
  delete values.updatedByUserId;
  return values as unknown as PlatformSettingsValues;
}

/** Every leaf of a settings document, keyed by dotted path. */
function flattenSettings(value: unknown, prefix = ""): Record<string, unknown> {
  if (isPlainObject(value)) {
    return Object.entries(value).reduce<Record<string, unknown>>(
      (leaves, [key, nested]) => ({
        ...leaves,
        ...flattenSettings(nested, prefix === "" ? key : `${prefix}.${key}`),
      }),
      {}
    );
  }
  return { [prefix]: value };
}

/**
 * The `before`/`after` audit snapshots of a settings write: only the leaves
 * that changed, keyed by dotted path.
 *
 * @param before - The document as it was stored.
 * @param after - The document as it was written.
 * @returns The two redaction-ready partial documents.
 */
export function settingsChangeSnapshot(
  before: PlatformSettingsValues,
  after: PlatformSettingsValues
): { before: Record<string, unknown>; after: Record<string, unknown> } {
  const previous = flattenSettings(before);
  const next = flattenSettings(after);
  const changed: { before: Record<string, unknown>; after: Record<string, unknown> } = {
    before: {},
    after: {},
  };

  for (const key of new Set([...Object.keys(previous), ...Object.keys(next)])) {
    if (JSON.stringify(previous[key]) === JSON.stringify(next[key])) {
      continue;
    }
    changed.before[key] = previous[key] ?? null;
    changed.after[key] = next[key] ?? null;
  }

  return changed;
}
